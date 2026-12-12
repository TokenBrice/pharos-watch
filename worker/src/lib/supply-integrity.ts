import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import {
  STATUS_SUPPLY_VALUE_THRESHOLDS,
} from "@shared/lib/status-thresholds";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import { readRecord } from "@shared/lib/type-guards";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { getCache, setCache } from "./db-cache";
import {
  STABLECOIN_PUBLICATION_GAP_ROUTINE_MAX_SHARE,
  classifyStablecoinPublicationGap,
  type StablecoinPublicationGapBand,
} from "./stablecoin-publication-coverage";
import {
  hasUsableStablecoinsPayload,
  loadStablecoinsCache,
} from "./stablecoins-cache";
import { getCompletedSupplySnapshot } from "./supply-snapshot-completion";
import { assessFreshnessTimestamp } from "./api-freshness-age";

/** Confirmation memory for the operator watchdog: a finding must persist across two runs. */
export const SUPPLY_INTEGRITY_CONFIRM_KEY = "cron-staleness-watchdog:supply-confirm:v1";
const SUPPLY_INTEGRITY_CONFIRM_RUNS = 2;
const MAX_REPORTED_IDS = 20;
const CHARTS_PUBLICATION_MAX_AGE_SEC = 2 * CRON_INTERVALS["sync-stablecoin-charts"];
const MAX_HELD_DRIFT_BASELINES = 50;
/** Reviewed levels move daily inside this band; anything wider is an ordinary finding. */
const REVIEWED_REBASELINE_TOLERANCE = 0.02;

/**
 * Reviewed one-shot re-baselines for verified real moves. A redemption or a
 * corrected vault perimeter leaves no in-band value to return to, so the
 * pre-move baseline would hold the drift finding forever. While a review is
 * active, an observed value within tolerance of the reviewed level is the
 * accepted level: it is not a fresh finding and its held baseline is dropped.
 * Any other value, or an expired review, keeps the ordinary 0.5-2x band.
 */
export interface ReviewedSupplyValueRebaseline {
  stablecoinId: string;
  baselineUsd: number;
  reviewedAt: number;
  expiresAt: number;
  evidenceUrls: readonly string[];
  reason: string;
}

export const REVIEWED_SUPPLY_VALUE_REBASELINES: readonly ReviewedSupplyValueRebaseline[] = [
  {
    stablecoinId: "usdglo-glo",
    baselineUsd: 2_391_401.42,
    reviewedAt: Date.UTC(2026, 11, 12, 3, 13) / 1000,
    expiresAt: Date.UTC(2026, 11, 26, 3, 13) / 1000,
    evidenceUrls: [
      "https://www.glodollar.org/articles/smart-contract-addresses",
      "https://stablecoins.llama.fi/stablecoin/155",
      "https://basescan.org/token/0x4f604735c1cf31399c6e711d5962b2b3e0225ad3",
    ],
    reason: "Base stock rose from 91,355.74 to 1,642,905.89 USDGLO between blocks 67,488,126 and 69,270,867. The eight issuer-listed deployments totaled 2,391,407.81 tokens on Dec 12, within 0.02% of the DefiLlama implied units.",
  },
  {
    stablecoinId: "xgld-unitas",
    baselineUsd: 9_811_811.72,
    reviewedAt: Date.UTC(2026, 11, 12, 3, 13) / 1000,
    expiresAt: Date.UTC(2026, 11, 26, 3, 13) / 1000,
    evidenceUrls: [
      "https://docs.unitas.so/overview/xgld.md",
      "https://bscscan.com/token/0xe60106a5cab7e7c64830919d36ab20caaf50ac91",
      "https://api.coingecko.com/api/v3/coins/unitas-gold",
    ],
    reason: "BNB Chain supply rose from 433.121036 to 2,623.213529 xGLD between blocks 138,047,028 and 138,838,777. The four deployments totaled 2,623.232342 tokens on Dec 12, within 0.1% of CoinGecko circulation. Backing remains unverified.",
  },
  {
    stablecoinId: "senpathusd-sentora",
    baselineUsd: 276_147.07,
    reviewedAt: Date.UTC(2026, 11, 5, 16, 3) / 1000,
    expiresAt: Date.UTC(2026, 11, 19, 16, 3) / 1000,
    evidenceUrls: [
      "https://explore.tempo.xyz/block/52380100",
      "https://explore.tempo.xyz/token/0x9a044ae05e5e6290dcf56afd69548565e957a626",
      "https://explore.tempo.xyz/token/0x20c0000000000000000000000000000000000000",
    ],
    reason: "Real withdrawal from the ~$22.4M daily level. Tempo block 52,380,100 reads totalAssets 276,285.83 pathUSD over 138,168.74 shares; at the $1.99862 NAV share price that is $276,147.07. pathUSD totalSupply fell 93% to 2,116,180.52 at the same block.",
  },
  {
    stablecoinId: "sparkusdtbc-spark",
    baselineUsd: 500_006.98,
    reviewedAt: Date.UTC(2026, 11, 6, 15, 2) / 1000,
    expiresAt: Date.UTC(2026, 11, 20, 15, 2) / 1000,
    evidenceUrls: [
      "https://etherscan.io/block/26571800",
      "https://etherscan.io/token/0xb0c424116172b55cbb6dd3136f5989f7959e5b91",
    ],
    reason: "Renewed 2026-12-06 15:02 UTC. The real withdrawal from the ~$67.25M level continued past the $936,110 reviewed on 2026-12-05: the 2026-12-06 00:00 UTC daily row still read $936,130 while the cache had moved on. Ethereum block 26,571,800 (14:37:35 UTC) reads totalAssets 500,006.98 USDT over 489,814.81 shares; at the $1.020808 NAV share price that is $500,006.98, matching the 14:45 UTC publication of $499,629.50.",
  },
  {
    stablecoinId: "autousd-auto-finance",
    baselineUsd: 2_541_640.94,
    reviewedAt: Date.UTC(2026, 11, 5, 16, 3) / 1000,
    expiresAt: Date.UTC(2026, 11, 19, 16, 3) / 1000,
    evidenceUrls: [
      "https://etherscan.io/block/26565035",
      "https://etherscan.io/token/0xa7569a44f348d3d70d8ad5889e50f78e33d80d35",
    ],
    reason: "Real withdrawal from the ~$8.02M daily level. Ethereum block 26,565,035 reads totalAssets 2,542,580.92 USDC over 2,276,533.08 shares; at the $1.11645 NAV share price that is $2,541,640.94.",
  },
  {
    stablecoinId: "moveusd-cfx",
    baselineUsd: 12_827_010.01,
    reviewedAt: Date.UTC(2026, 11, 5, 16, 3) / 1000,
    expiresAt: Date.UTC(2026, 11, 19, 16, 3) / 1000,
    evidenceUrls: [
      "https://explorer.solana.com/address/3AdhVEX6k85yNivHVXDEiY3WyP2WgFQTUZCahGaeC2qm",
      "https://stablecoins.llama.fi/stablecoin/389",
    ],
    reason: "Real multi-week redemption (~$115M on 2026-11-15, $42.9M held level). Finalized Solana getTokenSupply at context slot 477,836,892 reads 12,827,010.009254 MOVEUSD, matching DefiLlama 389's $12,827,010.01.",
  },
  {
    stablecoinId: "ethenausdc-steakhouse",
    baselineUsd: 47_221.04,
    reviewedAt: Date.UTC(2026, 11, 6, 15, 2) / 1000,
    expiresAt: Date.UTC(2026, 11, 20, 15, 2) / 1000,
    evidenceUrls: [
      "https://basescan.org/block/66873600",
      "https://basescan.org/token/0xbeeff0be997cca5b1c13a7433c2004637975739e",
    ],
    reason: "Renewed 2026-12-06 15:02 UTC. The $69,215 level reviewed on 2026-12-05 was a transient deposit (the 2026-12-06 00:00 UTC daily row); the vault is back at the ~$47.2K level it held on 2026-12-04 and 12-05 after the real withdrawal from ~$4.54M. Base block 66,873,600 (13:51:35 UTC) reads totalAssets 47,221.04 USDC over 46,396.95 shares; at the $1.017762 NAV share price that is $47,221.04, matching the 14:45 UTC publication of $47,202.11.",
  },
  {
    stablecoinId: "chfau-allunity",
    baselineUsd: 89_733_092.88,
    reviewedAt: Date.UTC(2026, 11, 5, 16, 3) / 1000,
    expiresAt: Date.UTC(2026, 11, 19, 16, 3) / 1000,
    evidenceUrls: [
      "https://etherscan.io/block/26565035",
      "https://etherscan.io/token/0xbd4dfc058eb95b8de5ceaf39966a1a70f5556f78",
      "https://www.coingecko.com/en/coins/allunity-chf",
    ],
    reason: "Real mint on 2026-12-03 (34.7M to 76.6M CHFAU; held level $40.63M). Ethereum block 26,565,035 reads 76,637,539.85 CHFAU totalSupply; at $1.17089 per CHF that is $89.73M, matching the CoinGecko cap published as $89,733,092.88.",
  },
  {
    stablecoinId: "steakusdc-steakhouse-base",
    baselineUsd: 113_063_857.42,
    reviewedAt: Date.UTC(2026, 11, 8, 14, 55) / 1000,
    expiresAt: Date.UTC(2026, 11, 22, 14, 55) / 1000,
    evidenceUrls: [
      "https://basescan.org/block/67736744",
      "https://basescan.org/token/0xbeef0e0834849acc03f0089f01f4f1eeb06873c9",
    ],
    reason: "Renewed 2026-12-08 14:55 UTC. Real net deposits carried the vault past the ~$106.55M level reviewed on 2026-12-05 (the 2026-12-07 00:00 UTC daily row read $113.05M). Base block 67,736,744 (13:48:44 UTC) reads totalAssets 113,063,857.42 USDC over 107,490,541.99 shares at the $1.05185 NAV share price, matching the ~$113.05M publication.",
  },
  {
    stablecoinId: "tmxn-tenbin",
    baselineUsd: 213_894,
    reviewedAt: Date.UTC(2026, 11, 8, 14, 55) / 1000,
    expiresAt: Date.UTC(2026, 11, 22, 14, 55) / 1000,
    evidenceUrls: [
      "https://etherscan.io/block/26585878",
      "https://etherscan.io/token/0x8d015afcb6f437010653352eb1e58152c4e23734",
      "https://etherscan.io/tx/0x71a59eef4eb3b10102ce1c088b585717255579a6dd86cacda1586527fb9d1c47",
      "https://etherscan.io/tx/0x2cc05be01f7685a0efabf3944c02eabc98b1cd8269d9272b8ce83103180cd2d3",
      "https://stablecoins.llama.fi/stablecoin/487",
    ],
    reason: "Real redemption from the ~$503K (10,020,216.49 tMXN) prior-day level: 5,775,000 tMXN were burned on 2026-12-07 02:43-02:55 UTC from 0x2c56d9420d3d8b6d9db5d5f95bc3c844a6019b6f, including 3,000,000 in 0x71a59eef..., 1,000,000 in 0x2cc05be0..., 764,000 in 0x356bb0b0... and 1,000 in 0x6c136e3b.... Ethereum block 26,585,878 (2026-12-08 13:48:11 UTC) reads totalSupply 4,245,216.49 tMXN. DefiLlama 487 publishes $213,232.09 at $0.05022879 (14:50 UTC); the reviewed $213,894 level sits within the 2% band of the MXN/USD publication rate.",
  },
  {
    stablecoinId: "pathusd-bridge",
    baselineUsd: 2_116_180.52,
    reviewedAt: Date.UTC(2026, 11, 7, 9, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 9, 0) / 1000,
    evidenceUrls: [
      "https://explore.tempo.xyz/block/52653479",
      "https://explore.tempo.xyz/token/0x20c0000000000000000000000000000000000000",
      "https://transparency.bridge.xyz/v0/stablecoins/path_usd",
      "https://stablecoins.llama.fi/stablecoin/385",
    ],
    reason: "Real 93% redemption between 2026-12-04 (Tempo block 52,200,000 totalSupply 30,153,931.79) and 2026-12-05 (block 52,300,000 totalSupply 2,116,180.52). Tempo block 52,653,479 (08:52:32 UTC) still reads 2,116,180.522684 pathUSD, matching Bridge transparency (total_onchain_amount 2,116,180.522684, reserves $2,167,522.52 at 08:50:44 UTC) and DefiLlama 385's $2,114,801.15 at $0.99935.",
  },
  {
    stablecoinId: "fusd-finchain",
    baselineUsd: 4_634_156.73,
    reviewedAt: Date.UTC(2026, 11, 7, 9, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 9, 0) / 1000,
    evidenceUrls: [
      "https://etherscan.io/block/26577286",
      "https://etherscan.io/tx/0x3a8952b790e7ee2f3825271a878c262871128637d4471d1c340c96e3bf9ea9d4",
      "https://etherscan.io/token/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://stablecoins.llama.fi/stablecoin/390",
    ],
    reason: "Real 3.19x mint on 2026-12-04 at Ethereum block 26,557,214 (+3,178,450.43 FUSD from 1,454,436.03 to 4,632,886.46, immediately locked in CCIP pool 0x37757748... for Avalanche). Ethereum block 26,577,286 (08:57:35 UTC) reads 4,634,156.45 totalSupply (4,131,325.43 in CCIP lockbox matching Avalanche 3,692,180.08 + Monad 437,088.14 + Sonic 2,057.21; 502,831.02 unlocked on Ethereum) plus 0.29 on exSat = 4,634,156.73, matching DefiLlama 390's $4,633,834.23.",
  },
];

export interface ReviewedSupplyCarry {
  stablecoinId: string;
  reviewedAt: number;
  expiresAt: number;
  owner?: "ops";
  reason: "defillama-list-fill-default-carry" | "nav-parent-price-gap" | "coingecko-cap-carry";
  evidence: string;
}

/** Operational acknowledgement only; publication and its carry ceiling are unchanged. */
export const REVIEWED_SUPPLY_CARRIES: readonly ReviewedSupplyCarry[] = [
  {
    stablecoinId: "said-gaib",
    reviewedAt: Date.UTC(2026, 11, 6, 15, 55) / 1000,
    expiresAt: Date.UTC(2026, 11, 20, 15, 55) / 1000,
    owner: "ops",
    reason: "nav-parent-price-gap",
    evidence: "Re-reviewed 2026-12-06 15:55 UTC. The live publication (https://api.pharos.watch/api/stablecoins) carries $13,759,710.65 of sAID onchain-total-supply with supplyRestored true and supplyObservedAt 2026-12-06T15:16:30Z. Parent AID intermittently reverts to a $0.998750 protocol-redeem fallback (priceObservedAt 2026-12-06T15:46:17Z, priceConfidence fallback), which fails the ERC-4626 NAV parent trust gate and leaves the carry active in ops status. Ops rechecks the carry when AID sustains an eligible NAV parent quote or by expiry.",
  },
];

/**
 * A review covers only the carry mechanism it was written for: a chain-dropout
 * quarantine carry, a tracked native-supply restore, or a CoinGecko cap restore.
 * A carry produced by any other path stays unacknowledged.
 */
function carryMatchesReview(
  asset: { supplyChainGuard?: { reason: string; status: string } | null; supplySource?: string | null },
  review: ReviewedSupplyCarry,
): boolean {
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
    && nowSec <= review.expiresAt
    && Math.abs(currentUsd - review.baselineUsd) <= review.baselineUsd * REVIEWED_REBASELINE_TOLERANCE);
}

export interface SupplyValueDriftFinding {
  stablecoinId: string;
  currentUsd: number;
  previousUsd: number;
  ratio: number;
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
  latestRunStartedAt: number | null;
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
    latestRunStartedAt: null,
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
): Promise<SupplyValueIntegrityReport> {
  const cache = await loadStablecoinsCache(db, { mode: "lenient" });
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
    const baselineUsd = establishedUsd != null && !isWithinValueBand(previousUsd / establishedUsd)
      ? establishedUsd
      : previousUsd;
    const ratio = currentUsd / baselineUsd;
    if (!isWithinValueBand(ratio) && !isReviewedValueRebaseline(asset.id, currentUsd, nowSec, rebaselines)) {
      driftFindings.push({ stablecoinId: asset.id, currentUsd, previousUsd: baselineUsd, ratio });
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
          heldDriftFindings.push({ stablecoinId, currentUsd, previousUsd: baselineUsd, ratio });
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

/**
 * Read the last two published `sync-stablecoins` generations and grade the
 * active supply-unavailable share. Two consecutive generations above the
 * routine band are required before this is an operator condition.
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
          `SELECT started_at, status, metadata
             FROM cron_runs
            WHERE job = 'sync-stablecoins'
            ORDER BY started_at DESC, id DESC
            LIMIT 2`,
        )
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
  if (!latest) return { ...unknownAvailabilityIntegrity("sync-stablecoins-runs-unavailable"), charts };
  const latestCoverage = parseActiveSupplyCoverage(latest.metadata);
  if (!latestCoverage || latestCoverage.observed + latestCoverage.unavailable <= 0) {
    return { ...unknownAvailabilityIntegrity("sync-stablecoins-supply-coverage-unavailable"), charts };
  }
  const total = latestCoverage.observed + latestCoverage.unavailable;
  const share = latestCoverage.unavailable / total;
  const previous = runs[1];
  const previousCoverage = previous ? parseActiveSupplyCoverage(previous.metadata) : null;
  const previousShare = previousCoverage && previousCoverage.observed + previousCoverage.unavailable > 0
    ? previousCoverage.unavailable / (previousCoverage.observed + previousCoverage.unavailable)
    : null;
  const threshold = STATUS_SUPPLY_VALUE_THRESHOLDS.activeSupplyShareThreshold;
  const consecutiveGenerations = share < threshold
    ? 0
    : previousShare != null && previousShare >= threshold ? 2 : 1;
  return {
    status: "ok",
    reason: null,
    observedCount: latestCoverage.observed,
    unavailableCount: latestCoverage.unavailable,
    share,
    consecutiveGenerations,
    latestRunStartedAt: latest.started_at,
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
  const carryThreshold = Math.max(
    1,
    Math.ceil(expectedActive * STATUS_SUPPLY_VALUE_THRESHOLDS.activeSupplyShareThreshold),
  );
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
      unknown: availability.status === "unknown",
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

function parseConfirmationState(value: string | null): Record<string, ConfirmationEntry> {
  if (!value) return {};
  try {
    const parsed = readRecord(JSON.parse(value));
    if (!parsed) return {};
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([id, entry]) => {
        if (!entry || typeof entry !== "object") return [];
        const record = entry as { signature?: unknown; runs?: unknown; held?: unknown };
        if (typeof record.signature !== "string" || !Number.isInteger(record.runs)) return [];
        const held = parseHeldBaselines(record.held);
        return [[id, {
          signature: record.signature,
          runs: Number(record.runs),
          ...(held ? { held } : {}),
        }] as const];
      }),
    );
  } catch {
    return {};
  }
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
    next[condition.id] = { signature: condition.signature, runs, ...(held ? { held } : {}) };
    return runs >= SUPPLY_INTEGRITY_CONFIRM_RUNS ? condition : { ...condition, active: false };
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
      latestRunStartedAt: report.availability.latestRunStartedAt,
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
