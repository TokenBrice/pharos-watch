import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import {
  STATUS_SUPPLY_VALUE_THRESHOLDS,
  getActiveAssetServiceBreadthThreshold,
} from "@shared/lib/status-thresholds";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import { readRecord } from "@shared/lib/type-guards";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { DEFAULT_SCHEDULED_SLOT_POLICY } from "./scheduled-slot-policy";
import { getCache, setCache } from "./db-cache";
import {
  STABLECOIN_PUBLICATION_GAP_ROUTINE_MAX_SHARE,
  classifyStablecoinPublicationGap,
  type StablecoinPublicationGapBand,
} from "./stablecoin-publication-coverage";
import {
  hasUsableStablecoinsPayload,
  loadStablecoinsCache,
  type StablecoinsCacheLoadResult,
} from "./stablecoins-cache";
import { getCompletedSupplySnapshot } from "./supply-snapshot-completion";
import { assessFreshnessTimestamp } from "./api-freshness-age";

/** Confirmation memory for the operator watchdog: a finding must persist across two runs (three for carry). */
export const SUPPLY_INTEGRITY_CONFIRM_KEY = "cron-staleness-watchdog:supply-confirm:v1";
const SUPPLY_INTEGRITY_CONFIRM_RUNS = 2;
const SUPPLY_CARRY_CONFIRM_RUNS = 3;
const MAX_REPORTED_IDS = 20;
const CHARTS_PUBLICATION_MAX_AGE_SEC = 2 * CRON_INTERVALS["sync-stablecoin-charts"];
const MAX_HELD_DRIFT_BASELINES = 50;
/** Seek bound that still reaches the prior published generation across a few failed attempts. */
const PUBLISHED_RUN_LOOKBACK_SEC = 4 * STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC;

/**
 * Reviewed one-shot re-baselines for verified real moves. A redemption or a
 * corrected vault perimeter leaves no in-band value to return to, so the
 * pre-move baseline would hold the drift finding forever. While a review is
 * active, a value inside the ordinary per-asset band around the reviewed level
 * is accepted: it is not a fresh finding and its held baseline is dropped, so
 * daily flows cannot re-seed the pre-move baseline (DEC-20261228-28). A value
 * outside that band, or an expired review, falls back to the daily baselines.
 */
export interface ReviewedSupplyValueRebaseline {
  stablecoinId: string;
  baselineUsd: number;
  reviewedAt: number;
  expiresAt: number;
  evidenceUrls: readonly string[];
  reason: string;
}

const DECEMBER_26_REVIEW_AT = Date.UTC(2026, 11, 26, 10, 12) / 1000;
const JANUARY_9_EXPIRY_AT = Date.UTC(2027, 0, 9, 10, 12) / 1000;
const DECEMBER_27_REVIEW_AT = Date.UTC(2026, 11, 27, 9, 45) / 1000;
const DECEMBER_27_REBASELINE_AT = Date.UTC(2026, 11, 27, 11, 15) / 1000;
const JANUARY_10_EXPIRY_AT = Date.UTC(2027, 0, 10, 11, 15) / 1000;
const DECEMBER_28_REBASELINE_AT = Date.UTC(2026, 11, 28, 0, 17) / 1000;
const JANUARY_11_EXPIRY_AT = Date.UTC(2027, 0, 11, 0, 17) / 1000;
const DECEMBER_28_BAND_REVIEW_AT = Date.UTC(2026, 11, 28, 19, 34) / 1000;
const JANUARY_11_BAND_EXPIRY_AT = Date.UTC(2027, 0, 11, 19, 34) / 1000;
const DECEMBER_30_REVIEW_AT = Date.UTC(2026, 11, 30, 17, 25) / 1000;
const JANUARY_13_EXPIRY_AT = Date.UTC(2027, 0, 13, 17, 25) / 1000;
const ethereumSupplyBlock = "https://etherscan.io/block/26713839";
const ethereumDec30SupplyBlock = "https://etherscan.io/block/26744505";

export const REVIEWED_SUPPLY_VALUE_REBASELINES: readonly ReviewedSupplyValueRebaseline[] = [
  {
    reviewedAt: DECEMBER_30_REVIEW_AT,
    expiresAt: JANUARY_13_EXPIRY_AT,
    stablecoinId: "yousd-yield-optimizer",
    baselineUsd: 5_928_715.49,
    evidenceUrls: [
      "https://basescan.org/block/77298398",
      ethereumDec30SupplyBlock,
      "https://arbiscan.io/block/538112911",
      "https://pharos.watch/stablecoin/yousd-yield-optimizer/",
    ],
    reason: "Reviewed 2026-12-30 17:25 UTC (Operator approval). Verified real ~63% multi-chain ERC-4626 vault redemption from $15.97M to $5.93M: Base finalized block 77298398 (0x9adcd8be6dc1b27e5e3dfe8bfe125bddf1359e745f07243fa872be8f9056160d) holds 1,968,390.402929 shares / 2,120,206.449535 USDC, Ethereum finalized block 26744505 (0xd0db7fbb351bdb7cdb0c23426dd68e8e1363e581517bd629102f9a2908cd9499) holds 3,374,440.800162 shares / 3,634,697.921315 USDC, and Arbitrum block 538112911 (0xc0cd0b557f91014b9b187f738d352937f00c8b7a65b19bc97ec3a5f9c07bec3b, two RPCs) holds 161,362.348714 shares / 173,807.742583 USDC (total $5,928,712.11; convertToAssets 1.077126-1.077127 USDC). Pharos publishes $5,928,715.49.",
  },
  {
    reviewedAt: DECEMBER_30_REVIEW_AT,
    expiresAt: JANUARY_13_EXPIRY_AT,
    stablecoinId: "usdcx-movement",
    baselineUsd: 242_606.67,
    evidenceUrls: [
      ethereumDec30SupplyBlock,
      "https://mainnet.movementnetwork.xyz/v1/accounts/0xba11833544a2f99eec743f41a228ca6ffa7f13c3b6b04681d5a79a8b75ff225e/resource/0x1::fungible_asset::ConcurrentSupply?ledger_version=247203651",
      "https://github.com/TokenBrice/pharos-watch/issues/2710",
      "https://pharos.watch/stablecoin/usdcx-movement/",
    ],
    reason: "Reviewed 2026-12-30 17:25 UTC (#2710, Operator approval following DEC-20261228-14 Ethereum+Arc xReserve reconciliation). Movement ledger 247203651 ConcurrentSupply is 242,606.674887 USDCx, reconciled to 242,654.674887 USDC combined Circle xReserve domain 10005 backing across Ethereum finalized block 26744505 (242,517.726969 USDC) and Arc block 39116618/39116619 (136.947918 USDC across two RPCs; +48.00 USDC / 1.98 bps excess, zero deficit). Pharos publishes $242,606.67.",
  },
  {
    reviewedAt: DECEMBER_28_BAND_REVIEW_AT,
    expiresAt: JANUARY_11_BAND_EXPIRY_AT,
    stablecoinId: "sparkusdtbc-spark",
    baselineUsd: 22_802_488.04,
    evidenceUrls: [
      "https://etherscan.io/block/26730912",
      "https://etherscan.io/address/0xb0c424116172b55cbb6dd3136f5989f7959e5b91",
      "https://pharos.watch/stablecoin/sparkusdtbc-spark/",
    ],
    reason: "DEC-20261228-28. The vault grew from about $500K last week and still moves by over $1M a day. At Ethereum block 26730912 (2026-12-28 19:29:35 UTC, 0xc2dfd799cf84bb0368aebfd8dd7073e577da553b13adfffd200ddc4a3c2ba900), PublicNode and MEV Blocker read totalSupply 22,316,394.785845 shares, totalAssets 22,811,270.363291 USDT and convertToAssets(1e18) 1.022175 USDT. Pharos publishes $22.80M. This supersedes the $24.80M review.",
  },
  {
    reviewedAt: DECEMBER_28_REBASELINE_AT,
    expiresAt: JANUARY_11_EXPIRY_AT,
    stablecoinId: "senpyusdmwin-sentora",
    baselineUsd: 76.01,
    evidenceUrls: [
      "https://etherscan.io/block/26725123",
      "https://etherscan.io/address/0x7cbcfc4f64be199ede6db1d916ddcdb69f666b57",
      "https://etherscan.io/tx/0xef37d83c437e37ff34297233053d1e57faa0082653caab48c61bf4573d57eed1",
    ],
    reason: "DEC-20261228-9. At Ethereum block 26725123 (Dec 28 00:03:35 UTC), PublicNode and Alchemy read 75.565816 shares and 76.006996 PYUSD. One mint and one burn since block 26720811 reconcile the net reduction of 196,124.528691 shares. Pharos still flagged the $76.01 publication against the old $197K base.",
  },
  {
    reviewedAt: DECEMBER_27_REBASELINE_AT,
    expiresAt: JANUARY_10_EXPIRY_AT,
    stablecoinId: "usda-alpha-partner",
    baselineUsd: 35_920_152.69,
    evidenceUrls: [
      "https://bscscan.com/block/141769431",
      "https://bscscan.com/token/0x17eafd08994305d8ace37efb82f1523177ec70ee",
      "https://stablecoins.llama.fi/stablecoin/405",
      "https://www.coingecko.com/en/coins/usda-3",
    ],
    reason: "DEC-20261227-1. Verified real ~50% BSC supply contraction from $74.05M to $35.92M. At BSC block 141769431 (0xb84e3ebb996cb24b28fe1f47efb18f7a0a2701dbc70ae6850700fb9b2a48afab), BSC totalSupply is 43,309,840.231164 USDA, matching DefiLlama detail 405 and CoinGecko usda-3 (~$0.832/USDA).",
  },
  {
    reviewedAt: DECEMBER_28_BAND_REVIEW_AT,
    expiresAt: JANUARY_11_BAND_EXPIRY_AT,
    stablecoinId: "sbc-brale",
    baselineUsd: 1_706_898.97,
    evidenceUrls: [
      "https://stablecoins.llama.fi/stablecoin/324",
      "https://brale.xyz/stablecoins/SBC",
      "https://explorer.solana.com/block/487113274",
      "https://etherscan.io/block/26730911",
      "https://basescan.org/block/76479172",
      "https://polygonscan.com/block/99853782",
    ],
    reason: "DEC-20261228-28. The old $19.2M baseline predates the December Solana contraction. On 2026-12-28 at 19:29-19:31 UTC, finalized or pinned reads were 743,936.98 SBC on Solana (slot 487113274), 523,123.17 on Ethereum (block 26730911), 270,328.41 on Base (block 76479172) and 58,086.44 on Polygon (block 99853782). All 11 chains counted by DefiLlama detail 324 held 1,709,350.69 SBC, consistent with the $1.71M Pharos publishes. This review covers that perimeter only. It omits Algorand, where one account outside the asset's reserve address has held about 6.16M SBC since June, and smaller deployments; that older coverage gap did not cause this drift.",
  },
  {
    reviewedAt: DECEMBER_26_REVIEW_AT,
    expiresAt: JANUARY_9_EXPIRY_AT,
    stablecoinId: "mantrausd-mantra",
    baselineUsd: 43_612.03,
    evidenceUrls: [
      "https://blockscout.mantrascan.io/block/20791347",
      "https://blockscout.mantrascan.io/token/0xd2b95283011e47257917770d28bb3ee44c849f6f",
      "https://stablecoins.llama.fi/stablecoin/333",
    ],
    reason: "DEC-20261226-5. MANTRA block 20791347 totalSupply and DefiLlama detail agree on 43,615.75827 tokens, down from about 286,000 on Dec 22. CoinGecko's 350,031 circulating count exceeds issued stock.",
  },
  {
    reviewedAt: DECEMBER_26_REVIEW_AT,
    expiresAt: JANUARY_9_EXPIRY_AT,
    stablecoinId: "sdlr-doma",
    baselineUsd: 3_374_392.02,
    evidenceUrls: [
      ethereumSupplyBlock,
      "https://etherscan.io/token/0x0b57b7333c43fe900d17a81bddc67c88c825afd6",
      "https://www.coingecko.com/en/coins/sdollar",
    ],
    reason: "DEC-20261226-5. Ethereum block 26713839 totalSupply matches CoinGecko's 2,354,679.68 SDLR, up from about 499,000. The silver-linked units were worth $3.37M at the Dec 26 review.",
  },
  {
    reviewedAt: DECEMBER_26_REVIEW_AT,
    expiresAt: JANUARY_9_EXPIRY_AT,
    stablecoinId: "usdq-quantoz",
    baselineUsd: 455_017.05,
    evidenceUrls: [
      ethereumSupplyBlock,
      "https://github.com/DefiLlama/peggedassets-server/pull/1072",
      "https://stablecoins.llama.fi/stablecoin/275",
    ],
    reason: "DEC-20261226-5, #2813. At Ethereum block 26713839 the treasury and contract owner held 1,546,006.181269 and zero of 2M USDQ respectively. Excluding these balances leaves 453,993.818731 on Ethereum, 455,512.61 across the reported chains.",
  },
  {
    stablecoinId: "sparkusdc-spark",
    baselineUsd: 3_139_165.88,
    reviewedAt: Date.UTC(2026, 11, 24, 11, 49) / 1000,
    expiresAt: Date.UTC(2027, 0, 7, 11, 49) / 1000,
    evidenceUrls: [
      "https://basescan.org/address/0x7bfa7c4f149e7415b73bdedfe609237e29cbf34a#readContract",
      "https://basescan.org/block/74612805",
      "https://pharos.watch/stablecoin/sparkusdc-spark/",
    ],
    reason: "Re-reviewed 2026-12-24 11:49 UTC. The December deposits left the single Base vault again. At block 74612805 (11:48:56 UTC, 0x9a47977b89578d6775cf2e2e378cbc64144451a2faa027f6a318d97a25ce3632), three RPC operators read 2,876,124 shares and 3,139,166 USDC of totalAssets, down from 19,271,881 shares and 21,022,969 USDC on Dec 19. convertToAssets(1e18) is 1.091456 USDC, so the share price did not fall. Pharos publishes $3.14M. This supersedes the $21.02M review.",
  },
];

export interface ReviewedSupplyCarry {
  stablecoinId: string;
  reviewedAt: number;
  expiresAt: number;
  owner?: "ops";
  supplyObservedAt?: number;
  reason: "defillama-list-fill-default-carry" | "nav-parent-price-gap" | "coingecko-cap-carry";
  evidence: string;
}

/** Operational acknowledgement only; publication and its carry ceiling are unchanged. */
export const REVIEWED_SUPPLY_CARRIES: readonly ReviewedSupplyCarry[] = [
  {
    stablecoinId: "stt-silvertimes",
    owner: "ops",
    reason: "coingecko-cap-carry",
    reviewedAt: DECEMBER_27_REVIEW_AT,
    expiresAt: Date.UTC(2027, 0, 1, 18, 35, 43) / 1000,
    supplyObservedAt: Date.UTC(2026, 11, 25, 18, 35, 43) / 1000,
    evidence: "Renewed 2026-12-27 09:45 UTC (DEC-20261226-6, 7d carry ceiling before DEC-20261226-9 2027-01-02 cutoff). CoinGecko silvertimes-token still reports last_updated_at 1798223743 (2026-12-25T18:35:43Z, $1,409,146.28 cap), matching Ethereum block 26720811 stock of 32,771.957 STT. https://www.coingecko.com/en/coins/silvertimes-token https://api.coingecko.com/api/v3/simple/price?ids=silvertimes-token&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true https://etherscan.io/block/26720811 https://etherscan.io/token/0x9f13a262ac5be07a8e6eac09d01daf00be5e0fce",
  },
];

/**
 * A review covers only the carry mechanism it was written for: a chain-dropout
 * quarantine carry, a tracked native-supply restore, or a CoinGecko cap restore.
 * A carry produced by any other path stays unacknowledged.
 */
function carryMatchesReview(
  asset: { supplyChainGuard?: { reason: string; status: string } | null; supplySource?: string | null;
    supplyObservedAt?: number | null },
  review: ReviewedSupplyCarry,
): boolean {
  if (review.supplyObservedAt != null && asset.supplyObservedAt !== review.supplyObservedAt) return false;
  const guard = asset.supplyChainGuard ?? null;
  return review.reason === "defillama-list-fill-default-carry"
    ? guard?.reason === "supply-chain-dropout" && guard.status === "quarantined"
    : guard == null && asset.supplySource === (review.reason === "coingecko-cap-carry"
      ? "coingecko-fallback" : "onchain-total-supply");
}

function isReviewedValueRebaseline(
  stablecoinId: string,
  currentUsd: number,
  nowSec: number,
  rebaselines: readonly ReviewedSupplyValueRebaseline[],
): boolean {
  return rebaselines.some((review) =>
    review.stablecoinId === stablecoinId
    && nowSec >= review.reviewedAt
    && nowSec < review.expiresAt
    && isWithinValueBand(currentUsd / review.baselineUsd));
}

/**
 * What `previousUsd` is: the latest daily row, the median of its comparable
 * predecessors (used when that row is itself an outlier), or the baseline held
 * since the drift was first raised.
 */
export type SupplyValueBaselineKind = "previous-row" | "established-median" | "held";

export interface SupplyValueDriftFinding {
  stablecoinId: string;
  currentUsd: number;
  previousUsd: number;
  ratio: number;
  baselineKind: SupplyValueBaselineKind;
}

export interface SupplyValueIntegrityReport {
  status: "ok" | "unknown";
  reason: string | null;
  checkedCount: number;
  excludedCount: number;
  driftFindings: SupplyValueDriftFinding[];
  /**
   * Findings still outside the band against the pre-rollover daily baseline.
   * They stay raised while the daily snapshot advances onto the drifted value.
   */
  heldDriftFindings: SupplyValueDriftFinding[];
  /** Pre-rollover baselines retained for the next run (active or not re-evaluable). */
  heldDriftBaselines: Record<string, number>;
  /** A held baseline could not be re-evaluated this run (unreadable current value or state). */
  heldDriftUnknownReason: string | null;
  aggregateCurrentUsd: number | null;
  aggregatePreviousUsd: number | null;
  aggregateRatio: number | null;
  frozen: boolean;
  carryIds: string[];
  carryOldestAgeSec: number | null;
  carryUnclockedCount: number;
  acknowledgedCarryReviews: ReviewedSupplyCarry[];
  expiredCarryReviewIds: string[];
  unacknowledgedCarryIds: string[];
  unacknowledgedCarryOldestAgeSec: number | null;
  unacknowledgedCarryUnclockedCount: number;
  expectedActiveCount: number;
  cacheUpdatedAt: number | null;
  historyFromDate: number | null;
}

export interface SupplyAvailabilityIntegrityReport {
  status: "ok" | "unknown";
  reason: string | null;
  observedCount: number | null;
  unavailableCount: number | null;
  share: number | null;
  consecutiveGenerations: number;
  /** Why the prior generation could not confirm or rule out a streak; null when it could, or when nothing was graded. */
  previousGenerationReason: string | null;
  /** Clock of the graded generation: the served cache's `updated_at`, matched to the run that published it. */
  latestRunStartedAt: number | null;
  /** Observed `updated_at` of the served cache, graded or not; null only when no valid clock was read. */
  servedGeneration: number | null;
  /** Age budget applied to `servedGeneration`. */
  maxAgeSec: number;
  charts: {
    status: "ok" | "unknown" | "truncated";
    reason: string | null;
    runStartedAt: number | null;
    codes: string[];
    /** Non-USD buckets the published generation withheld for unreviewed drift. */
    quarantinedBuckets?: string[];
    maxAgeSec: number;
  };
}

export interface SupplySnapshotIntegrityReport {
  status: "ok" | "unknown";
  reason: string | null;
  expectedDate: number;
  snapshotDate: number | null;
  due: boolean;
  current: boolean;
  identityVerified: boolean;
  expectedActiveCount: number | null;
  accountedActiveCount: number | null;
  writtenRows: number | null;
  persistedRows: number | null;
  unavailableActiveIds: string[] | null;
  band: StablecoinPublicationGapBand | null;
}

export interface SupplyIntegrityReport {
  observedAt: number;
  value: SupplyValueIntegrityReport;
  availability: SupplyAvailabilityIntegrityReport;
  snapshot: SupplySnapshotIntegrityReport;
  /** Dimensions whose evidence read failed this run; missing or malformed evidence is not listed. */
  readFailures?: string[];
}

interface SupplyHistoryRow {
  stablecoin_id: string;
  snapshot_date: number;
  circulating_usd: number;
  supply_provenance: string | null;
}

interface SyncStablecoinsRunRow {
  started_at: number;
  status: string;
  metadata: string | null;
  /** `updated_at` of the served stablecoins cache, read in the same statement. */
  served_generation: number | null;
  /** 1 only when an unrecorded run with a live, heartbeating lease started at or before the served generation. */
  served_run_in_flight: number | null;
}

interface ChartsRunRow {
  started_at: number;
  status: string;
  metadata: string | null;
}

interface ChartsContinuityEvidence {
  status: "ok" | "unknown" | "truncated";
  reason: string | null;
  runStartedAt: number | null;
  codes: string[];
  quarantinedBuckets?: string[];
}

function parseChartsRuns(rows: ChartsRunRow[], nowSec: number): ChartsContinuityEvidence {
  const row = rows[0];
  if (!row) return { status: "unknown", reason: "sync-stablecoin-charts-run-unavailable", runStartedAt: null, codes: [] };
  let parsed: unknown;
  try {
    parsed = row.metadata ? JSON.parse(row.metadata) : null;
  } catch {
    return { status: "unknown", reason: "sync-stablecoin-charts-metadata-unreadable", runStartedAt: row.started_at, codes: [] };
  }
  if (!parsed || typeof parsed !== "object") {
    return { status: "unknown", reason: "sync-stablecoin-charts-metadata-unavailable", runStartedAt: row.started_at, codes: [] };
  }
  const metadata = parsed as {
    reason?: unknown;
    cacheWriteMode?: unknown;
    lastWriteAdvanced?: unknown;
    quality?: { reason?: unknown; codes?: unknown; buckets?: unknown };
  };
  const reason = typeof metadata.reason === "string"
    ? metadata.reason
    : typeof metadata.quality?.reason === "string" ? metadata.quality.reason : null;
  const codes = Array.isArray(metadata.quality?.codes)
    ? metadata.quality.codes.filter((code): code is string => typeof code === "string").slice(0, 10)
    : [];
  if (reason === "chart-history-truncated") {
    return { status: "truncated", reason, runStartedAt: row.started_at, codes };
  }
  // Completed buckets carry no publishing-run identity; only these successful
  // no-ops may defer to earlier evidence, without crossing a failed read/run.
  if (row.status === "ok" && reason === "cadence_bucket_completed" && rows.length > 1) {
    return parseChartsRuns(rows.slice(1), nowSec);
  }
  // Only a run that actually published (or confirmed a newer canonical cache)
  // is recovery evidence. A cadence skip, error, or unconfirmed CAS skip is
  // unknown, never a healthy chart generation (R2).
  const published = reason !== "cadence_bucket_completed"
    && (metadata.cacheWriteMode === "published" || metadata.lastWriteAdvanced === true);
  if ((row.status === "ok" || row.status === "degraded") && published) {
    if (row.started_at > nowSec || nowSec - row.started_at > CHARTS_PUBLICATION_MAX_AGE_SEC) {
      return { status: "unknown", reason: "sync-stablecoin-charts-publication-stale", runStartedAt: row.started_at, codes };
    }
    const quarantinedBuckets = reason === "chart-bucket-drift-quarantined" && Array.isArray(metadata.quality?.buckets)
      ? metadata.quality.buckets.filter((bucket): bucket is string => typeof bucket === "string").slice(0, 10)
      : [];
    return { status: "ok", reason: null, runStartedAt: row.started_at, codes, quarantinedBuckets };
  }
  return {
    status: "unknown",
    reason: row.status === "error" ? "sync-stablecoin-charts-run-error" : "sync-stablecoin-charts-no-publication-evidence",
    runStartedAt: row.started_at,
    codes,
  };
}

function unknownValueIntegrity(reason: string): SupplyValueIntegrityReport {
  return {
    status: "unknown",
    reason,
    checkedCount: 0,
    excludedCount: 0,
    driftFindings: [],
    heldDriftFindings: [],
    heldDriftBaselines: {},
    heldDriftUnknownReason: null,
    aggregateCurrentUsd: null,
    aggregatePreviousUsd: null,
    aggregateRatio: null,
    frozen: false,
    carryIds: [],
    carryOldestAgeSec: null,
    carryUnclockedCount: 0,
    acknowledgedCarryReviews: [],
    expiredCarryReviewIds: [],
    unacknowledgedCarryIds: [],
    unacknowledgedCarryOldestAgeSec: null,
    unacknowledgedCarryUnclockedCount: 0,
    expectedActiveCount: WORKER_ACTIVE_IDS.size,
    cacheUpdatedAt: null,
    historyFromDate: null,
  };
}

function unknownAvailabilityIntegrity(reason: string): SupplyAvailabilityIntegrityReport {
  return {
    status: "unknown",
    reason,
    observedCount: null,
    unavailableCount: null,
    share: null,
    consecutiveGenerations: 0,
    previousGenerationReason: null,
    latestRunStartedAt: null,
    servedGeneration: null,
    maxAgeSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC,
    charts: { status: "unknown", reason: null, runStartedAt: null, codes: [], maxAgeSec: CHARTS_PUBLICATION_MAX_AGE_SEC },
  };
}

function unknownSnapshotIntegrity(reason: string, expectedDate: number, due: boolean): SupplySnapshotIntegrityReport {
  return {
    status: "unknown",
    reason,
    expectedDate,
    snapshotDate: null,
    due,
    current: false,
    identityVerified: false,
    expectedActiveCount: null,
    accountedActiveCount: null,
    writtenRows: null,
    persistedRows: null,
    unavailableActiveIds: null,
    band: null,
  };
}

function isWithinValueBand(ratio: number): boolean {
  return ratio >= STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioFloor
    && ratio <= STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioCeiling;
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** A daily row's value when its provenance matches the current source and it was not guard-repaired. */
function comparableHistoryUsd(row: SupplyHistoryRow, supplySource: string): number | null {
  const parsed = parseSupplyObservationProvenance(row.supply_provenance);
  const provenance = parsed.provenance;
  if (parsed.invalid || provenance == null || provenance.supplyChainGuard != null
    || provenance.supplySource !== supplySource) return null;
  return Number.isFinite(row.circulating_usd) && row.circulating_usd > 0 ? row.circulating_usd : null;
}

/**
 * Compare each active cached `circulating` value with the latest daily
 * `supply_history` row. Only rows with matching, non-repair provenance enter
 * the comparison; carried and repaired values are counted as exclusions, never
 * as observed drift (ADR-8 / ADR-28).
 */
async function loadSupplyValueIntegrity(
  db: D1Database,
  nowSec: number,
  rebaselines: readonly ReviewedSupplyValueRebaseline[],
  carries: readonly ReviewedSupplyCarry[],
  loadCachedStablecoins?: () => Promise<StablecoinsCacheLoadResult>,
): Promise<SupplyValueIntegrityReport> {
  const cache = loadCachedStablecoins
    ? await loadCachedStablecoins()
    : await loadStablecoinsCache(db, { mode: "lenient" });
  if (!hasUsableStablecoinsPayload(cache)) {
    return unknownValueIntegrity(`stablecoins-cache-${cache.reason}`);
  }

  const today = startOfUtcDaySec(new Date(nowSec * 1000));
  const fromDate = today - STATUS_SUPPLY_VALUE_THRESHOLDS.historyWindowDays * 24 * 3600;
  // Newest first per asset: the latest daily row is the comparison baseline and
  // its in-window predecessors decide whether that row is itself an outlier.
  let previousByAsset: Map<string, SupplyHistoryRow[]> | null = null;
  try {
    const rows = await runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT /* supply-integrity-previous-rows */
                  stablecoin_id, snapshot_date, circulating_usd, supply_provenance
             FROM supply_history
            WHERE snapshot_date >= ? AND snapshot_date < ?`,
        )
        .bind(fromDate, today)
        .all<SupplyHistoryRow>(),
    );
    previousByAsset = new Map();
    for (const row of rows.results ?? []) {
      const assetRows = previousByAsset.get(row.stablecoin_id) ?? [];
      assetRows.push(row);
      previousByAsset.set(row.stablecoin_id, assetRows);
    }
    for (const assetRows of previousByAsset.values()) assetRows.sort((a, b) => b.snapshot_date - a.snapshot_date);
  } catch {
    // The carry signal comes from the cache and survives a history read
    // failure; the value comparison itself stays unknown (R2/R7).
  }

  const report = unknownValueIntegrity("stablecoins-cache-usable");
  report.status = "ok";
  report.reason = null;
  report.cacheUpdatedAt = cache.updatedAt;
  const driftFindings: SupplyValueDriftFinding[] = [];
  const currentValues: Record<string, number> = {};
  const quarantinedIds = new Set<string>();
  const carryIds: string[] = [];
  let carryOldestAgeSec: number | null = null;
  let carryUnclockedCount = 0;
  let checkedCount = 0;
  let excludedCount = 0;
  let currentSum = 0;
  let previousSum = 0;

  for (const asset of cache.payload.peggedAssets) {
    if (!WORKER_ACTIVE_IDS.has(asset.id)) continue;

    const currentUsd = getCirculatingRawOrNull(asset);
    if (currentUsd === null && asset.supplyUnavailableReason != null) quarantinedIds.add(asset.id);
    // A carry publishes an older value. A restored row with no value (its carry
    // window expired) is unavailable supply, counted by the availability read.
    if (asset.supplyRestored === true && currentUsd !== null) {
      carryIds.push(asset.id);
      const review = carries.find((entry) => entry.stablecoinId === asset.id);
      const acknowledged = review != null && nowSec >= review.reviewedAt && nowSec < review.expiresAt
        && carryMatchesReview(asset, review);
      if (acknowledged) report.acknowledgedCarryReviews.push(review);
      else {
        report.unacknowledgedCarryIds.push(asset.id);
        if (review != null && nowSec >= review.expiresAt && carryMatchesReview(asset, review)) {
          report.expiredCarryReviewIds.push(asset.id);
        }
      }
      const observedAt = asset.supplyObservedAt;
      // A future-dated observation has no admissible age: it counts as unclocked
      // rather than clamping the skew to a brand-new carry.
      const ageSec = typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt > 0
        ? assessFreshnessTimestamp(nowSec, observedAt).ageSeconds
        : null;
      if (ageSec != null) {
        carryOldestAgeSec = carryOldestAgeSec == null ? ageSec : Math.max(carryOldestAgeSec, ageSec);
        if (!acknowledged) report.unacknowledgedCarryOldestAgeSec = Math.max(report.unacknowledgedCarryOldestAgeSec ?? 0, ageSec);
      } else {
        carryUnclockedCount++;
        if (!acknowledged) report.unacknowledgedCarryUnclockedCount++;
      }
    }

    if (currentUsd !== null
      && asset.supplyRestored !== true
      && asset.supplyGapFill == null
      && asset.supplyChainGuard == null
      && asset.supplyUnavailableReason == null
      && typeof asset.supplySource === "string" && asset.supplySource.length > 0) {
      currentValues[asset.id] = currentUsd;
    }
    const previousRows = previousByAsset?.get(asset.id);
    const previous = previousRows?.[0];
    if (currentUsd === null || previousRows == null || previous == null) {
      excludedCount++;
      continue;
    }
    if (asset.supplyRestored === true || asset.supplyGapFill != null || asset.supplyChainGuard != null
      || asset.supplyUnavailableReason != null) {
      excludedCount++;
      continue;
    }
    if (typeof asset.supplySource !== "string" || asset.supplySource.length === 0) {
      excludedCount++;
      continue;
    }
    const supplySource = asset.supplySource;
    const previousUsd = comparableHistoryUsd(previous, supplySource);
    if (previousUsd == null) {
      excludedCount++;
      continue;
    }

    checkedCount++;
    currentSum += currentUsd;
    previousSum += previousUsd;
    // A latest daily row outside the band of its comparable predecessors'
    // median is itself an outlier (e.g. a bad valuation at snapshot time).
    // Comparing against it would raise a finding on the recovery and seed the
    // outlier as the held baseline, pinning the drift forever; compare with
    // the established level instead. A real move still breaches that level.
    const predecessorUsd = previousRows.slice(1)
      .map((row) => comparableHistoryUsd(row, supplySource))
      .filter((value): value is number => value != null);
    const establishedUsd = predecessorUsd.length > 0 ? medianOf(predecessorUsd) : null;
    const [baselineUsd, baselineKind]: [number, SupplyValueBaselineKind] =
      establishedUsd != null && !isWithinValueBand(previousUsd / establishedUsd)
        ? [establishedUsd, "established-median"]
        : [previousUsd, "previous-row"];
    const ratio = currentUsd / baselineUsd;
    if (!isWithinValueBand(ratio) && !isReviewedValueRebaseline(asset.id, currentUsd, nowSec, rebaselines)) {
      driftFindings.push({ stablecoinId: asset.id, currentUsd, previousUsd: baselineUsd, ratio, baselineKind });
    }
  }

  // A finding raised against yesterday's daily row must survive the midnight
  // rollover that moves that row's value onto the cache: recovery needs the
  // current value back inside the band, not just a newer snapshot baseline.
  const heldDriftFindings: SupplyValueDriftFinding[] = [];
  const heldDriftBaselines: Record<string, number> = {};
  const recoveredFromHeld = new Set<string>();
  let heldDriftUnknownReason: string | null = null;
  try {
    const state = parseConfirmationState(
      (await getCache(db, SUPPLY_INTEGRITY_CONFIRM_KEY))?.value ?? null,
    );
    const held = state["value-drift"]?.held ?? {};
    const freshIds = new Set(driftFindings.map((finding) => finding.stablecoinId));
    const unresolvedIds: string[] = [];
    for (const [stablecoinId, baselineUsd] of Object.entries(held)) {
      if (!WORKER_ACTIVE_IDS.has(stablecoinId)) continue;
      const currentUsd = currentValues[stablecoinId];
      if (currentUsd == null) {
        heldDriftBaselines[stablecoinId] = baselineUsd;
        // A named quarantine publishes no value to drift (R8) and the
        // availability read owns it; the baseline waits for its return.
        if (!quarantinedIds.has(stablecoinId)) unresolvedIds.push(stablecoinId);
        continue;
      }
      // A reviewed real move supersedes the pre-move baseline: the observed
      // level is the accepted one, so no return to the old baseline is due.
      if (isReviewedValueRebaseline(stablecoinId, currentUsd, nowSec, rebaselines)) continue;
      const ratio = currentUsd / baselineUsd;
      if (ratio < STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioFloor
        || ratio > STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioCeiling) {
        heldDriftBaselines[stablecoinId] = baselineUsd;
        if (!freshIds.has(stablecoinId)) {
          heldDriftFindings.push({ stablecoinId, currentUsd, previousUsd: baselineUsd, ratio, baselineKind: "held" });
        }
      } else {
        // The value returned to the pre-rollover level: this run's move back
        // from the bad snapshot is recovery, not a new drift finding.
        recoveredFromHeld.add(stablecoinId);
      }
    }
    if (unresolvedIds.length > 0) heldDriftUnknownReason = "held-drift-value-unavailable";
  } catch {
    heldDriftUnknownReason = "supply-confirmation-state-read-failed";
  }
  const effectiveDriftFindings = recoveredFromHeld.size === 0
    ? driftFindings
    : driftFindings.filter((finding) => !recoveredFromHeld.has(finding.stablecoinId));

  effectiveDriftFindings.sort((a, b) => a.ratio - b.ratio || a.stablecoinId.localeCompare(b.stablecoinId));
  heldDriftFindings.sort((a, b) => a.ratio - b.ratio || a.stablecoinId.localeCompare(b.stablecoinId));
  carryIds.sort();
  report.unacknowledgedCarryIds.sort();
  report.expiredCarryReviewIds.sort();
  report.acknowledgedCarryReviews.sort((a, b) => a.expiresAt - b.expiresAt || a.stablecoinId.localeCompare(b.stablecoinId));
  report.checkedCount = checkedCount;
  report.excludedCount = excludedCount;
  report.driftFindings = effectiveDriftFindings;
  report.heldDriftFindings = heldDriftFindings;
  report.heldDriftBaselines = heldDriftBaselines;
  report.heldDriftUnknownReason = heldDriftUnknownReason;
  report.carryIds = carryIds;
  report.carryOldestAgeSec = carryOldestAgeSec;
  report.carryUnclockedCount = carryUnclockedCount;
  report.historyFromDate = fromDate;
  if (previousByAsset == null) {
    report.status = "unknown";
    report.reason = "supply-history-read-failed";
    return report;
  }
  if (checkedCount < STATUS_SUPPLY_VALUE_THRESHOLDS.minComparableAssets || previousSum <= 0) {
    report.status = "unknown";
    report.reason = "insufficient-comparable-history";
    return report;
  }
  report.aggregateCurrentUsd = currentSum;
  report.aggregatePreviousUsd = previousSum;
  report.aggregateRatio = currentSum / previousSum;
  // A whole-feed freeze is only meaningful when most of the active cohort is
  // comparable; a small static remainder can legitimately repeat.
  report.frozen = checkedCount >= Math.ceil(
    WORKER_ACTIVE_IDS.size * STATUS_SUPPLY_VALUE_THRESHOLDS.frozenMinComparableShare,
  ) && Math.abs(currentSum - previousSum)
    <= previousSum * STATUS_SUPPLY_VALUE_THRESHOLDS.aggregateFrozenTolerance;
  return report;
}

function parseActiveSupplyCoverage(metadata: string | null): { observed: number; unavailable: number } | null {
  if (!metadata) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as {
    priceSourceHealth?: { active?: { supplyCoverage?: unknown; totalAssets?: unknown }; supplyCoverage?: unknown };
    supplyChainGuard?: { unavailableAssetCount?: unknown };
  };
  const coverage = record.priceSourceHealth?.active?.supplyCoverage
    ?? record.priceSourceHealth?.supplyCoverage;
  if (!coverage || typeof coverage !== "object") return null;
  const { observedCount, unavailableCount } = coverage as { observedCount?: unknown; unavailableCount?: unknown };
  if (!Number.isInteger(observedCount) || !Number.isInteger(unavailableCount)
    || Number(observedCount) < 0 || Number(unavailableCount) < 0) {
    return null;
  }
  // Guard quarantines publish a carry (graded as carried supply), so they are
  // not unavailable supply. The guard's own unavailable count stays a floor:
  // the final coverage tallies priced assets only.
  const guardUnavailable = record.supplyChainGuard?.unavailableAssetCount;
  return {
    observed: Number(observedCount),
    unavailable: Math.max(Number(unavailableCount),
      Number.isInteger(guardUnavailable) && Number(guardUnavailable) >= 0 ? Number(guardUnavailable) : 0),
  };
}

const isGenerationClock = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

/** The publication clock of a run that wrote the cache (its cache `updated_at`), or null for any other attempt. */
function publishedGenerationOf(row: SyncStablecoinsRunRow): { clock: number | null } | null {
  let metadata: Record<string, unknown> | null | undefined;
  try {
    metadata = readRecord(JSON.parse(row.metadata ?? "null"));
  } catch {
    return null;
  }
  if (metadata?.cacheWriteMode !== "published") return null;
  return { clock: isGenerationClock(metadata.outputPublishedAt) ? metadata.outputPublishedAt : null };
}

/**
 * Unavailable-supply share of the generation before `served`. Only a clock
 * strictly older than the served one proves a second generation; an unclocked,
 * duplicate or reversed run is unavailable evidence, never a confirmation.
 */
function gradePreviousGeneration(
  previous: SyncStablecoinsRunRow | undefined,
  served: number,
): { share: number; reason: null } | { share: null; reason: string } {
  const unavailable = (reason: string) => ({ share: null, reason: `sync-stablecoins-previous-publication-${reason}` });
  const generation = previous ? publishedGenerationOf(previous) : null;
  if (!previous || !generation) return unavailable("unavailable");
  if (generation.clock == null) return unavailable("clock-unavailable");
  if (generation.clock >= served) return unavailable("clock-not-older");
  const coverage = parseActiveSupplyCoverage(previous.metadata);
  const total = coverage ? coverage.observed + coverage.unavailable : 0;
  if (!coverage || total <= 0) return unavailable("supply-coverage-unavailable");
  return { share: coverage.unavailable / total, reason: null };
}

/** The served generation breaches the budget, but its predecessor cannot say whether that is a streak. */
export function isSupplyStreakUnknown(availability: SupplyAvailabilityIntegrityReport): boolean {
  return availability.status === "ok" && availability.previousGenerationReason != null
    && availability.share != null && availability.share >= STATUS_SUPPLY_VALUE_THRESHOLDS.activeSupplyShareThreshold;
}

/**
 * Read the last two published `sync-stablecoins` generations and grade the
 * active supply-unavailable share. Only the served generation is graded: the
 * served cache clock must equal the newest published run's own clock, and any
 * other pairing is unknown with the reason it could not be matched. Two
 * generations above the routine band, the earlier on a strictly older clock, are
 * required before this is an operator condition. Failed and no-write attempts
 * are not generations; they neither supply coverage nor hide the publication
 * readers are still served.
 */
async function loadSupplyAvailabilityIntegrity(
  db: D1Database,
  nowSec: number,
): Promise<SupplyAvailabilityIntegrityReport> {
  // Sibling reads are independent: a failed charts read must not discard valid
  // supply-coverage evidence, and vice versa (R2/R7).
  const [rows, chartsRows] = await Promise.all([
    runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT started_at, status, metadata,
                  (SELECT updated_at FROM cache WHERE key = 'stablecoins') AS served_generation,
                  EXISTS (
                    SELECT 1
                      FROM cron_run_progress AS progress
                      JOIN cron_leases AS lease
                        ON lease.job = progress.job
                       AND lease.lease_owner = progress.lease_owner
                       AND lease.lease_until >= ?
                       AND lease.heartbeat_at > ?
                     WHERE progress.job = 'sync-stablecoins'
                       AND progress.started_at <= (SELECT updated_at FROM cache WHERE key = 'stablecoins')
                       AND NOT EXISTS (
                         SELECT 1 FROM cron_runs AS recorded
                          WHERE recorded.job = progress.job AND recorded.started_at = progress.started_at
                       )
                  ) AS served_run_in_flight
             FROM cron_runs
            WHERE job = 'sync-stablecoins'
              AND started_at >= ?
              AND status IN ('ok', 'degraded')
              AND CASE WHEN json_valid(metadata)
                    THEN json_extract(metadata, '$.cacheWriteMode') END = 'published'
            ORDER BY started_at DESC, id DESC
            LIMIT 2`,
        )
        .bind(nowSec, nowSec - DEFAULT_SCHEDULED_SLOT_POLICY.childSilenceSec, nowSec - PUBLISHED_RUN_LOOKBACK_SEC)
        .all<SyncStablecoinsRunRow>(),
    ).catch(() => null),
    runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT started_at, status, metadata
             FROM cron_runs
            WHERE job = 'sync-stablecoin-charts'
            ORDER BY started_at DESC, id DESC
            LIMIT 8`,
        )
        .all<ChartsRunRow>(),
    ).catch(() => null),
  ]);
  const chartsEvidence = chartsRows == null
    ? { status: "unknown" as const, reason: "sync-stablecoin-charts-read-failed", runStartedAt: null, codes: [] }
    : parseChartsRuns(chartsRows.results ?? [], nowSec);
  const charts = { ...chartsEvidence, maxAgeSec: CHARTS_PUBLICATION_MAX_AGE_SEC };
  if (rows == null) return { ...unknownAvailabilityIntegrity("sync-stablecoins-runs-read-failed"), charts };
  const runs = rows.results ?? [];
  const latest = runs[0];
  // An ungraded verdict still names the clock it judged and the budget it used (ADR-30).
  const servedGeneration = isGenerationClock(latest?.served_generation) ? latest.served_generation : null;
  const unavailable = (reason: string) => ({ ...unknownAvailabilityIntegrity(reason), servedGeneration, charts });
  const generation = latest ? publishedGenerationOf(latest) : null;
  if (!latest || !generation) return unavailable("sync-stablecoins-publication-unavailable");
  if (servedGeneration == null) return unavailable("sync-stablecoins-served-generation-unavailable");
  // The clock is a run's own start time, so even small future skew is not a served generation.
  if (servedGeneration > nowSec) return unavailable("sync-stablecoins-served-generation-future");
  if (nowSec - servedGeneration > STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC) {
    return unavailable("sync-stablecoins-publication-stale");
  }
  if (generation.clock == null) return unavailable("sync-stablecoins-publication-clock-unavailable");
  if (servedGeneration < generation.clock) return unavailable("sync-stablecoins-served-generation-older");
  if (servedGeneration > generation.clock) {
    // Elapsed time cannot tell a finishing run from an abandoned one; its live lease can.
    return unavailable(latest.served_run_in_flight === 1
      ? "sync-stablecoins-served-generation-recording"
      : "sync-stablecoins-served-generation-unrecorded");
  }
  const latestCoverage = parseActiveSupplyCoverage(latest.metadata);
  if (!latestCoverage || latestCoverage.observed + latestCoverage.unavailable <= 0) {
    return unavailable("sync-stablecoins-supply-coverage-unavailable");
  }
  const total = latestCoverage.observed + latestCoverage.unavailable;
  const share = latestCoverage.unavailable / total;
  const previous = gradePreviousGeneration(runs[1], servedGeneration);
  const threshold = STATUS_SUPPLY_VALUE_THRESHOLDS.activeSupplyShareThreshold;
  const consecutiveGenerations = share < threshold
    ? 0
    : previous.share != null && previous.share >= threshold ? 2 : 1;
  return {
    status: "ok",
    reason: null,
    observedCount: latestCoverage.observed,
    unavailableCount: latestCoverage.unavailable,
    share,
    consecutiveGenerations,
    previousGenerationReason: previous.reason,
    latestRunStartedAt: servedGeneration,
    servedGeneration,
    maxAgeSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC,
    charts,
  };
}

async function loadSupplySnapshotIntegrity(
  db: D1Database,
  nowSec: number,
): Promise<SupplySnapshotIntegrityReport> {
  const expectedDate = startOfUtcDaySec(new Date(nowSec * 1000));
  const due = nowSec - expectedDate >= STATUS_SUPPLY_VALUE_THRESHOLDS.snapshotDueGraceSec;
  const marker = await getCompletedSupplySnapshot(db);
  if (!marker) {
    // Absence cannot distinguish a fresh deployment from a stopped producer;
    // it stays unknown rather than claiming an overdue generation. A marker
    // dated before today is positive evidence the producer ran and stopped.
    return unknownSnapshotIntegrity("snapshot-completion-marker-missing", expectedDate, due);
  }
  const current = marker.snapshotDate === expectedDate;
  const report: SupplySnapshotIntegrityReport = {
    status: "ok",
    reason: null,
    expectedDate,
    snapshotDate: marker.snapshotDate,
    due,
    current,
    identityVerified: marker.coverageIdentityVerified,
    expectedActiveCount: marker.expectedActiveCount,
    accountedActiveCount: marker.accountedActiveCount,
    writtenRows: marker.ownedRowIds?.length ?? null,
    persistedRows: null,
    unavailableActiveIds: marker.unavailableActiveIds,
    band: null,
  };
  if (!current) return report;

  const row = await runWithOverloadRetry(() =>
    db
      .prepare("SELECT COUNT(*) AS count FROM supply_history WHERE snapshot_date = ?")
      .bind(marker.snapshotDate)
      .first<{ count: number | null }>(),
  );
  if (row?.count == null || !Number.isInteger(row.count) || row.count < 0) {
    return { ...report, status: "unknown", reason: "supply-history-row-count-unavailable" };
  }
  report.persistedRows = row.count;
  if (report.unavailableActiveIds != null && report.expectedActiveCount != null) {
    report.band = classifyStablecoinPublicationGap({
      expectedActiveCount: report.expectedActiveCount,
      missingActiveIds: report.unavailableActiveIds,
    });
  }
  return report;
}

export interface SupplyIntegrityReadOptions {
  signal?: AbortSignal;
  rebaselines?: readonly ReviewedSupplyValueRebaseline[];
  carries?: readonly ReviewedSupplyCarry[];
  /** Assessment-local shared lenient stablecoins cache loader. */
  loadStablecoinsCache?: () => Promise<StablecoinsCacheLoadResult>;
}

async function settle<T>(
  load: () => Promise<T>,
  fallback: (reason: string) => T,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (signal?.aborted) throw error;
    return fallback(error instanceof Error ? error.message : String(error));
  }
}

/** Load every supply-integrity dimension independently; a failed read stays unknown. */
export async function loadSupplyIntegrityReport(
  db: D1Database,
  nowSec: number,
  options: SupplyIntegrityReadOptions = {},
): Promise<SupplyIntegrityReport> {
  const expectedDate = startOfUtcDaySec(new Date(nowSec * 1000));
  const thrown = new Set<string>();
  const failed = <T>(dimension: string, fallback: (reason: string) => T) => (reason: string) => {
    thrown.add(dimension);
    return fallback(reason);
  };
  const [value, availability, snapshot] = await Promise.all([
    settle(
      () => loadSupplyValueIntegrity(
        db,
        nowSec,
        options.rebaselines ?? REVIEWED_SUPPLY_VALUE_REBASELINES,
        options.carries ?? REVIEWED_SUPPLY_CARRIES,
        options.loadStablecoinsCache,
      ),
      failed("value", unknownValueIntegrity),
      options.signal,
    ),
    settle(() => loadSupplyAvailabilityIntegrity(db, nowSec), failed("availability", unknownAvailabilityIntegrity), options.signal),
    settle(
      () => loadSupplySnapshotIntegrity(db, nowSec),
      failed("snapshot", (reason) => unknownSnapshotIntegrity(
        reason,
        expectedDate,
        nowSec - expectedDate >= STATUS_SUPPLY_VALUE_THRESHOLDS.snapshotDueGraceSec,
      )),
      options.signal,
    ),
  ]);
  // Loaders name their own failed reads `*-read-failed`; a thrown loader is one too.
  const readFailures = ([
    ["value", value.reason],
    ["value-held-drift", value.heldDriftUnknownReason],
    ["availability", availability.reason],
    ["charts", availability.charts.reason],
    ["snapshot", snapshot.reason],
  ] as const).filter(([dimension, reason]) => thrown.has(dimension) || reason?.endsWith("-read-failed"))
    .map(([dimension]) => dimension);
  return { observedAt: nowSec, value, availability, snapshot, readFailures };
}

export type SupplyIntegrityConditionId =
  | "value-drift"
  | "availability"
  | "carry"
  | "snapshot-overdue"
  | "snapshot-partial"
  | "charts-history";

export interface SupplyIntegrityCondition {
  id: SupplyIntegrityConditionId;
  label: string;
  active: boolean;
  unknown: boolean;
  /** Stable across runs while the same finding persists; confirmation resets when it changes. */
  signature: string;
  /**
   * Pre-rollover evidence retained while drifting or quarantined, so a changing
   * snapshot baseline is not mistaken for recovery. Omitted when the evidence
   * read failed and the previous state must stand.
   */
  held?: Record<string, number>;
}

function formatIds(ids: readonly string[]): string {
  return ids.slice(0, 3).join(", ") + (ids.length > 3 ? `, +${ids.length - 3} more` : "");
}

function formatShare(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

function isoDay(seconds: number | null): string {
  return seconds == null ? "none" : new Date(seconds * 1000).toISOString().slice(0, 10);
}

/**
 * Translate a read report into operator-watch conditions. `unknown` marks a
 * detector whose own evidence could not be read; the transition machine keeps
 * its prior state instead of treating that as recovery (R2).
 */
export function buildSupplyIntegrityConditions(report: SupplyIntegrityReport): SupplyIntegrityCondition[] {
  const value = report.value;
  const valueDrift = value.driftFindings;
  const heldDrift = value.heldDriftFindings;
  const aggregateBreached = value.aggregateRatio != null
    && (value.aggregateRatio < STATUS_SUPPLY_VALUE_THRESHOLDS.aggregateRatioFloor
      || value.aggregateRatio > STATUS_SUPPLY_VALUE_THRESHOLDS.aggregateRatioCeiling);
  const valueActive = valueDrift.length > 0 || heldDrift.length > 0 || value.frozen || aggregateBreached;
  const valueLabel = [
    valueDrift.length > 0
      ? `${valueDrift.length} asset(s) outside ${STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioFloor}-${STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioCeiling}x (${formatIds(valueDrift.map((finding) => `${finding.stablecoinId} ${finding.ratio.toFixed(2)}x`))})`
      : null,
    heldDrift.length > 0
      ? `${heldDrift.length} asset(s) still outside ${STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioFloor}-${STATUS_SUPPLY_VALUE_THRESHOLDS.perAssetRatioCeiling}x of the pre-rollover daily baseline (${formatIds(heldDrift.map((finding) => `${finding.stablecoinId} ${finding.ratio.toFixed(2)}x`))})`
      : null,
    aggregateBreached && value.aggregateRatio != null
      ? `total ${value.aggregateRatio.toFixed(2)}x outside ${STATUS_SUPPLY_VALUE_THRESHOLDS.aggregateRatioFloor}-${STATUS_SUPPLY_VALUE_THRESHOLDS.aggregateRatioCeiling}x`
      : null,
    value.frozen ? "cohort total unchanged across generations" : null,
  ].filter((part): part is string => part != null).join("; ");
  // Keep every retained pre-rollover baseline, then add the latest daily row
  // for assets that started drifting this run. Membership never keys the
  // condition; it changes only the label.
  const nextHeld: Record<string, number> = { ...value.heldDriftBaselines };
  for (const finding of valueDrift) {
    if (nextHeld[finding.stablecoinId] == null) nextHeld[finding.stablecoinId] = finding.previousUsd;
  }
  const heldState = Object.fromEntries(
    Object.entries(nextHeld)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, MAX_HELD_DRIFT_BASELINES),
  );
  const expectedActive = value.expectedActiveCount;
  // Align operator paging breadth with /status service breadth (5% of active
  // cohort, ~20 coins) while still alerting on any single asset carried >48h.
  // /status keeps the 1% supply_carry_stale warning visible on /admin/.
  const carryThreshold = getActiveAssetServiceBreadthThreshold(expectedActive)
    ?? Math.max(1, Math.ceil(expectedActive * STATUS_SUPPLY_VALUE_THRESHOLDS.activeSupplyShareThreshold));
  const carryActive = value.unacknowledgedCarryIds.length >= carryThreshold
    || (value.unacknowledgedCarryOldestAgeSec != null && value.unacknowledgedCarryOldestAgeSec > STATUS_SUPPLY_VALUE_THRESHOLDS.carryStaleAfterSec);
  const carryLabel = [
    `${value.unacknowledgedCarryIds.length} carried asset(s)`,
    value.unacknowledgedCarryOldestAgeSec != null ? `oldest ${Math.floor(value.unacknowledgedCarryOldestAgeSec / 3600)}h` : null,
    value.unacknowledgedCarryUnclockedCount > 0 ? `${value.unacknowledgedCarryUnclockedCount} without an observation clock` : null,
    value.unacknowledgedCarryIds.length > 0 ? formatIds(value.unacknowledgedCarryIds) : null,
  ].filter((part): part is string => part != null).join(", ");

  const availability = report.availability;
  const availabilityActive = availability.status === "ok" && availability.consecutiveGenerations >= 2;
  const availabilityLabel = availability.status === "ok" && availability.share != null
    ? `${formatShare(availability.share)} unavailable (${availability.unavailableCount}/${(availability.observedCount ?? 0) + (availability.unavailableCount ?? 0)}) `
      + `for ${availability.consecutiveGenerations} generation(s); budget ${formatShare(STATUS_SUPPLY_VALUE_THRESHOLDS.activeSupplyShareThreshold)}; `
      + `producer sync-stablecoins, generation ${availability.latestRunStartedAt != null ? new Date(availability.latestRunStartedAt * 1000).toISOString() : "unknown"}`
    : "supply availability evidence unavailable";

  const snapshot = report.snapshot;
  const snapshotOverdue = snapshot.status === "ok" && snapshot.due && !snapshot.current;
  const snapshotRowsMissing = snapshot.current
    && snapshot.persistedRows != null
    && snapshot.writtenRows != null
    && snapshot.persistedRows < snapshot.writtenRows;
  const snapshotBandActive = snapshot.band === "elevated" || snapshot.band === "systemic";
  const snapshotPartial = snapshot.current && (snapshotRowsMissing || snapshotBandActive);
  const snapshotPartialLabel = [
    snapshot.expectedActiveCount != null && snapshot.unavailableActiveIds != null
      ? `${snapshot.unavailableActiveIds.length}/${snapshot.expectedActiveCount} active asset(s) have unavailable supply; budget ${formatShare(STABLECOIN_PUBLICATION_GAP_ROUTINE_MAX_SHARE)}`
      : null,
    snapshot.unavailableActiveIds != null && snapshot.unavailableActiveIds.length > 0
      ? formatIds(snapshot.unavailableActiveIds)
      : null,
    snapshotRowsMissing ? `persisted ${snapshot.persistedRows} of ${snapshot.writtenRows} written row(s)` : null,
  ].filter((part): part is string => part != null).join("; ");
  const snapshotOverdueLabel = snapshot.snapshotDate == null
    ? `snapshot overdue: producer snapshot-supply has no completion marker; budget ${STATUS_SUPPLY_VALUE_THRESHOLDS.snapshotDueGraceSec / 60}m after UTC midnight`
    : `snapshot overdue: producer snapshot-supply last wrote ${isoDay(snapshot.snapshotDate)} (today ${isoDay(snapshot.expectedDate)}); `
      + `budget ${STATUS_SUPPLY_VALUE_THRESHOLDS.snapshotDueGraceSec / 60}m after UTC midnight`;

  return [
    {
      id: "value-drift",
      label: valueActive ? valueLabel : "value drift",
      active: valueActive,
      // A persisted finding whose current value could not be re-read holds its
      // prior state instead of claiming recovery (R2).
      unknown: !valueActive && (value.status === "unknown" || value.heldDriftUnknownReason != null),
      // Constant identity: membership and ratios stay in the label, so a
      // changing drift cohort never resets confirmation.
      signature: "value-drift",
      ...(value.heldDriftUnknownReason === "supply-confirmation-state-read-failed"
        ? {}
        : { held: heldState }),
    },
    {
      id: "availability",
      label: availabilityLabel,
      active: availabilityActive,
      // A breach whose predecessor is unavailable neither confirms nor clears a standing streak.
      unknown: availability.status === "unknown" || isSupplyStreakUnknown(availability),
      signature: "unavailable-supply",
    },
    {
      id: "carry",
      label: carryActive ? `carried supply: ${carryLabel}` : "carried supply",
      active: carryActive,
      // Carry is read from the cache alone; only a failed cache read is unknown.
      unknown: value.cacheUpdatedAt == null,
      // Constant identity: membership and age stay in the label, so a coin
      // entering or leaving the carried cohort never resets confirmation.
      signature: "carried-supply",
    },
    {
      id: "snapshot-overdue",
      label: snapshotOverdueLabel,
      active: snapshotOverdue,
      unknown: snapshot.status === "unknown",
      signature: snapshot.snapshotDate == null ? "none" : String(snapshot.snapshotDate),
    },
    {
      id: "snapshot-partial",
      label: snapshotPartial ? `partial supply snapshot: ${snapshotPartialLabel}` : "partial supply snapshot",
      active: snapshotPartial,
      // A current marker without the unavailable-evidence field (legacy) or a
      // failed row read cannot certify a complete snapshot (R2).
      unknown: snapshot.current && (snapshot.status === "unknown" || snapshot.unavailableActiveIds == null),
      signature: `${snapshot.unavailableActiveIds?.join(",") ?? ""}|${snapshot.persistedRows ?? ""}/${snapshot.writtenRows ?? ""}`,
    },
    {
      id: "charts-history",
      label: availability.charts.status === "truncated"
        ? `producer sync-stablecoin-charts published a discontinuous history on generation `
          + `${availability.charts.runStartedAt != null ? new Date(availability.charts.runStartedAt * 1000).toISOString() : "unknown"}`
          + `${availability.charts.codes.length > 0 ? ` (${availability.charts.codes.join(", ")})` : ""}; budget 80% of prior points`
        : "chart history continuity",
      active: availability.charts.status === "truncated",
      unknown: availability.charts.status === "unknown",
      signature: "chart-history-truncated",
    },
  ];
}

interface ConfirmationEntry {
  signature: string;
  runs: number;
  /** Drift baselines retained while drifting or quarantined. */
  held?: Record<string, number>;
}

function parseHeldBaselines(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value)
    .filter((entry): entry is [string, number] =>
      typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > 0)
    .slice(0, MAX_HELD_DRIFT_BASELINES);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Throws on a corrupt row, so both callers take their failed-read path. An empty state would restart the
 * confirmation counts and drop the held baselines, letting a drifted value pass as the new normal.
 */
function parseConfirmationState(value: string | null): Record<string, ConfirmationEntry> {
  if (!value) return {};
  const parsed = readRecord(JSON.parse(value));
  if (!parsed) throw new Error("Supply integrity confirmation state is not an object");
  return Object.fromEntries(
    Object.entries(parsed).map(([id, entry]) => {
      const record = readRecord(entry);
      if (typeof record?.signature !== "string" || !Number.isInteger(record.runs)) {
        throw new Error(`Supply integrity confirmation state is malformed for ${id}`);
      }
      const held = parseHeldBaselines(record.held);
      return [id, {
        signature: record.signature,
        runs: Number(record.runs),
        ...(held ? { held } : {}),
      }] as const;
    }),
  );
}

/**
 * Require the same finding signature on consecutive watchdog runs before it is
 * raised. A confirmation-state read/write failure marks every condition
 * unknown so the caller keeps prior transition state instead of claiming
 * recovery.
 */
export async function confirmSupplyIntegrityConditions(
  db: D1Database,
  conditions: readonly SupplyIntegrityCondition[],
  options: { signal?: AbortSignal } = {},
): Promise<SupplyIntegrityCondition[]> {
  let previous: Record<string, ConfirmationEntry>;
  try {
    previous = parseConfirmationState((await getCache(db, SUPPLY_INTEGRITY_CONFIRM_KEY, options.signal))?.value ?? null);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return conditions.map((condition) => ({ ...condition, unknown: true }));
  }
  const next: Record<string, ConfirmationEntry> = {};
  const confirmed = conditions.map((condition) => {
    if (condition.unknown) {
      if (previous[condition.id] != null) next[condition.id] = previous[condition.id];
      return condition;
    }
    if (!condition.active) {
      // Keep quarantine evidence without counting an unavailable value as a breach.
      if (condition.held && Object.keys(condition.held).length > 0) {
        next[condition.id] = { signature: condition.signature, runs: 0, held: condition.held };
      }
      return condition;
    }
    const runs = previous[condition.id]?.signature === condition.signature
      ? previous[condition.id].runs + 1
      : 1;
    // An unreadable hold leaves the prior baselines standing; an empty map
    // explicitly clears them because every held value recovered.
    const held = condition.held ?? previous[condition.id]?.held;
    const requiredRuns = condition.id === "carry" ? SUPPLY_CARRY_CONFIRM_RUNS : SUPPLY_INTEGRITY_CONFIRM_RUNS;
    next[condition.id] = { signature: condition.signature, runs, ...(held ? { held } : {}) };
    return runs >= requiredRuns ? condition : { ...condition, active: false };
  });
  try {
    await setCache(db, SUPPLY_INTEGRITY_CONFIRM_KEY, JSON.stringify(next), options.signal);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return conditions.map((condition) => ({ ...condition, unknown: true }));
  }
  return confirmed;
}

/** Compact operator metadata; bounded IDs keep the sentinel row inside its persistence budget. */
export function compactSupplyIntegrityReport(report: SupplyIntegrityReport): Record<string, unknown> {
  return {
    observedAt: report.observedAt,
    value: {
      status: report.value.status,
      reason: report.value.reason,
      checkedCount: report.value.checkedCount,
      excludedCount: report.value.excludedCount,
      driftCount: report.value.driftFindings.length,
      driftIds: report.value.driftFindings.slice(0, MAX_REPORTED_IDS).map((finding) => finding.stablecoinId),
      heldDriftCount: report.value.heldDriftFindings.length,
      heldDriftIds: report.value.heldDriftFindings.slice(0, MAX_REPORTED_IDS).map((finding) => finding.stablecoinId),
      heldDriftUnknownReason: report.value.heldDriftUnknownReason,
      aggregateRatio: report.value.aggregateRatio,
      frozen: report.value.frozen,
      carryCount: report.value.carryIds.length,
      carryIds: report.value.carryIds.slice(0, MAX_REPORTED_IDS),
      carryOldestAgeSec: report.value.carryOldestAgeSec,
      carryUnclockedCount: report.value.carryUnclockedCount,
      acknowledgedCarryReviews: report.value.acknowledgedCarryReviews,
      expiredCarryReviewIds: report.value.expiredCarryReviewIds,
      unacknowledgedCarryCount: report.value.unacknowledgedCarryIds.length,
      unacknowledgedCarryIds: report.value.unacknowledgedCarryIds.slice(0, MAX_REPORTED_IDS),
      unacknowledgedCarryOldestAgeSec: report.value.unacknowledgedCarryOldestAgeSec,
      unacknowledgedCarryUnclockedCount: report.value.unacknowledgedCarryUnclockedCount,
      cacheUpdatedAt: report.value.cacheUpdatedAt,
    },
    availability: {
      status: report.availability.status,
      reason: report.availability.reason,
      observedCount: report.availability.observedCount,
      unavailableCount: report.availability.unavailableCount,
      share: report.availability.share,
      consecutiveGenerations: report.availability.consecutiveGenerations,
      previousGenerationReason: report.availability.previousGenerationReason,
      latestRunStartedAt: report.availability.latestRunStartedAt,
      servedGeneration: report.availability.servedGeneration,
      maxAgeSec: report.availability.maxAgeSec,
      charts: report.availability.charts,
    },
    snapshot: {
      status: report.snapshot.status,
      reason: report.snapshot.reason,
      expectedDate: report.snapshot.expectedDate,
      snapshotDate: report.snapshot.snapshotDate,
      due: report.snapshot.due,
      current: report.snapshot.current,
      identityVerified: report.snapshot.identityVerified,
      expectedActiveCount: report.snapshot.expectedActiveCount,
      accountedActiveCount: report.snapshot.accountedActiveCount,
      writtenRows: report.snapshot.writtenRows,
      persistedRows: report.snapshot.persistedRows,
      unavailableCount: report.snapshot.unavailableActiveIds?.length ?? null,
      unavailableActiveIds: report.snapshot.unavailableActiveIds?.slice(0, MAX_REPORTED_IDS) ?? null,
      band: report.snapshot.band,
    },
  };
}
