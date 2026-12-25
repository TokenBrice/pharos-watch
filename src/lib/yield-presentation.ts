import type {
  YieldCalculationMode,
  YieldDecisionReasonCode,
  YieldDecisionRejectionReasonCode,
  YieldEvidenceClass,
  YieldOpportunityClass,
  YieldOpportunityCriticalEvidence,
  YieldPysNullReason,
  YieldScoreQualification,
} from "@shared/types/yield-vocabulary";
import type {
  YieldRankChangeAttribution,
} from "@shared/types/yield-evidence-schemas";
import type { SafetyGrade } from "@shared/types/report-card-grade";
import { computePYS } from "@shared/lib/yield-scoring";
import { YIELD_RANK_CHANGE_DRIVER_LABELS } from "@/lib/yield-source-presentation";
import { getYieldBenchmarkDisplayLabel } from "@/lib/yield-benchmark";
import type { CsvColumn } from "@/lib/exports/csv";
import type { YieldExportRow } from "@/lib/yield-row-types";
import { formatYieldRatioPercent, resolveYieldScoreQualification } from "@/lib/yield-constants";

const YIELD_CSV_COLUMNS = {
  id: { header: "ID", accessor: (row) => row.id },
  symbol: { header: "Symbol", accessor: (row) => row.symbol },
  name: { header: "Name", accessor: (row) => row.name },
  apy30d: { header: "APY 30d (%)", accessor: (row) => row.apy30d },
  pys: { header: "PYS", accessor: (row) => row.pharosYieldScore ?? "NR" },
  qualification: { header: "PYS qualification", accessor: resolveYieldScoreQualification },
  nullReason: { header: "PYS null reason", accessor: (row) => row.pysNullReason ?? "" },
  safetyGrade: { header: "Safety grade", accessor: (row) => row.safetyGrade ?? "unknown" },
  safetyScore: {
    header: "Safety score",
    accessor: (row) => (row.safetyGrade === null ? "unknown" : row.safetyScore ?? "NR"),
  },
  safetyProvenance: { header: "Safety provenance", accessor: (row) => row.provenance?.safetyProvenance ?? "unknown" },
  source: { header: "Yield source", accessor: (row) => row.yieldSource },
  type: { header: "Yield type", accessor: (row) => row.yieldType },
  posture: { header: "Source posture", accessor: (row) => row.sourcePosture ?? "unknown" },
  confidence: { header: "Source confidence", accessor: (row) => row.provenance?.confidenceTier ?? "unknown" },
  riskPenalty: { header: "Source risk penalty", accessor: (row) => row.sourceRisk?.sourceRiskPenalty ?? "unknown" },
  riskScore: { header: "Source risk score", accessor: (row) => row.sourceRisk?.sourceRiskScore ?? "unknown" },
  age: { header: "Source age seconds", accessor: (row) => row.sourceRisk?.sourceAgeSeconds ?? "unknown" },
  venue: { header: "Venue risk tier", accessor: (row) => row.sourceRisk?.venueRiskTier ?? "unknown" },
  completeness: { header: "Evidence completeness (%)", accessor: (row) => formatYieldRatioPercent(row.provenance?.evidenceCompleteness) },
  benchmark: {
    header: "Benchmark",
    accessor: (row) => (row.benchmarkLabel ? getYieldBenchmarkDisplayLabel(row) : "unknown"),
  },
  tvl: { header: "TVL USD", accessor: (row) => row.sourceTvlUsd ?? "unknown" },
  stability: { header: "Stability (%)", accessor: (row) => formatYieldRatioPercent(row.yieldStability) },
  warnings: { header: "Warnings", accessor: (row) => row.warningSignals.join(" | ") },
  url: { header: "Provider URL", accessor: (row) => row.yieldSourceUrl ?? "" },
  depth: { header: "Depth", accessor: (row) => row.sourceDepthLens },
} satisfies Record<string, CsvColumn<YieldExportRow>>;

export const YIELD_LEADERBOARD_CSV_COLUMNS: CsvColumn<YieldExportRow>[] = [
  YIELD_CSV_COLUMNS.id, YIELD_CSV_COLUMNS.symbol, YIELD_CSV_COLUMNS.name, YIELD_CSV_COLUMNS.apy30d,
  YIELD_CSV_COLUMNS.pys, YIELD_CSV_COLUMNS.qualification, YIELD_CSV_COLUMNS.nullReason,
  YIELD_CSV_COLUMNS.safetyGrade, YIELD_CSV_COLUMNS.safetyScore, YIELD_CSV_COLUMNS.safetyProvenance,
  YIELD_CSV_COLUMNS.source, YIELD_CSV_COLUMNS.type, YIELD_CSV_COLUMNS.posture, YIELD_CSV_COLUMNS.confidence,
  YIELD_CSV_COLUMNS.riskPenalty, YIELD_CSV_COLUMNS.riskScore, YIELD_CSV_COLUMNS.age, YIELD_CSV_COLUMNS.venue,
  YIELD_CSV_COLUMNS.completeness, YIELD_CSV_COLUMNS.benchmark, YIELD_CSV_COLUMNS.tvl,
  YIELD_CSV_COLUMNS.stability, YIELD_CSV_COLUMNS.warnings, YIELD_CSV_COLUMNS.url,
];

export const YIELD_COMPARE_CSV_COLUMNS: CsvColumn<YieldExportRow>[] = [
  YIELD_CSV_COLUMNS.id, YIELD_CSV_COLUMNS.symbol, YIELD_CSV_COLUMNS.name, YIELD_CSV_COLUMNS.apy30d,
  YIELD_CSV_COLUMNS.pys, YIELD_CSV_COLUMNS.qualification, YIELD_CSV_COLUMNS.nullReason,
  YIELD_CSV_COLUMNS.safetyGrade, YIELD_CSV_COLUMNS.safetyScore, YIELD_CSV_COLUMNS.safetyProvenance,
  { ...YIELD_CSV_COLUMNS.source, header: "Source" }, YIELD_CSV_COLUMNS.posture, YIELD_CSV_COLUMNS.riskScore,
  YIELD_CSV_COLUMNS.venue, YIELD_CSV_COLUMNS.depth, YIELD_CSV_COLUMNS.stability,
  YIELD_CSV_COLUMNS.benchmark, YIELD_CSV_COLUMNS.tvl, YIELD_CSV_COLUMNS.warnings, YIELD_CSV_COLUMNS.url,
];

export const PYS_NULL_REASON_TEXT: Record<YieldPysNullReason, string> = {
  "apy-non-positive": "30d APY ≤ 0",
  "effective-yield-non-positive": "Effective yield ≤ 0 after benchmark",
  "scaling-invalid": "Scaling factor unavailable",
  "missing-inputs": "Missing inputs",
  "source-stale": "Source observation stale",
  "source-freshness-unknown": "Source observation time unavailable",
  "benchmark-stale": "Benchmark stale",
  "safety-unrated": "Safety evidence not rated",
  "opportunity-evidence-missing": "Opportunity risk evidence missing",
};

export const YIELD_CALCULATION_MODE_LABELS: Record<YieldCalculationMode, string> = {
  "direct-read": "Direct read",
  "exchange-rate-math": "Exchange-rate math",
  "market-api": "Market API",
  "benchmark-model": "Benchmark model",
  "price-return": "Price return",
};

export const YIELD_EVIDENCE_CLASS_LABELS: Record<YieldEvidenceClass, string> = {
  "direct-first-party": "Direct first-party",
  "direct-onchain": "Direct onchain",
  "curated-observation": "Curated observation",
  "discovered-observation": "Discovered observation",
  "modeled-proxy": "Modeled proxy",
  fallback: "Fallback evidence",
};

export const YIELD_SCORE_QUALIFICATION_LABELS: Record<YieldScoreQualification, string> = {
  rated: "Rated",
  estimated: "Estimated",
  partial: "Partial evidence",
  NR: "Not rated",
};

/**
 * An "external opportunity" that is the issuer's own opt-in product (sUSDe,
 * sfrxUSD, Frankencoin Savings) rather than a third-party venue: a native
 * wrapper, or a venue whose protocol is the issuer named in the coin id
 * (`zchf-frankencoin` · `frankencoin`, `gho-aave` · `aave-v3`). Either way
 * holding the coin alone does not earn it; only the venue differs.
 */
/**
 * The Safety Score a yield surface may show. A default-safety score is a PYS
 * input, not a measurement, so its score, letter and risk zone read as
 * unavailable. Tokenized funds are not graded.
 */
export function resolveYieldDisplaySafety(row: {
  safetyScore: number | null;
  safetyGrade: SafetyGrade | "NR" | null;
  isTokenizedFund?: boolean;
  provenance?: { usedDefaultSafety?: boolean; safetyProvenance?: string | null } | null;
}): { usedDefaultSafety: boolean; safetyScore: number | null; safetyGrade: SafetyGrade | null } {
  const usedDefaultSafety = row.provenance?.usedDefaultSafety === true
    || row.provenance?.safetyProvenance === "default-safety";
  const observed = !usedDefaultSafety && !row.isTokenizedFund;
  return {
    usedDefaultSafety,
    safetyScore: observed ? row.safetyScore : null,
    safetyGrade: observed && row.safetyGrade !== "NR" ? row.safetyGrade : null,
  };
}

export function isIssuerOwnYieldVenue(ranking: {
  id: string;
  sourceRisk?: { deploymentPlace?: string | null; venueProtocol?: string | null } | null;
}): boolean {
  if (ranking.sourceRisk?.deploymentPlace === "native-wrapper") return true;
  const issuer = ranking.id.split("-")[1];
  const venue = ranking.sourceRisk?.venueProtocol?.toLowerCase().split("-")[0];
  return issuer != null && issuer !== "" && venue === issuer;
}

export const YIELD_SOURCE_FACT_LABELS = {
  holder: "Holder yield",
  external: "External opportunity",
  issuerOptIn: "Opt-in protocol yield",
  estimated: "Estimated",
  changed: "source changed",
  venue: "Venue",
  priceReturn: "Estimated from price appreciation, not a quoted deposit rate.",
  fallbackLink: "View yield opportunities",
  loading: "Loading yield source details…",
  unavailable: "This source is unavailable in the latest ranking snapshot.",
  loadError: "Yield source details could not be refreshed.",
  sheetTitle: "Yield source details",
  heuristicDrivers: "Heuristic movement context, not a causal score decomposition",
} as const;

export function formatYieldBenchmarkSpread(spread: number, label: string, rate: number | null): string {
  const reference = `${label}${rate != null ? ` (${rate.toFixed(2)}%)` : ""}`;
  return Math.abs(spread) < 0.005
    ? `within displayed precision of ${reference}`
    : `${Math.abs(spread).toFixed(2)} pp ${spread > 0 ? "above" : "below"} ${reference}`;
}

export function formatYieldApyDelta(delta: number): string {
  const displayed = Math.abs(delta) < 0.005 ? 0 : delta;
  return `${displayed >= 0 ? "+" : ""}${displayed.toFixed(2)} pp`;
}

export function formatYieldBenchmarkSpreadChip(spread: number): string {
  return `${formatYieldApyDelta(spread)} vs benchmark`;
}

export function formatYieldDriverContext(key: string, value: number): string {
  const signed = `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
  if (key === "sourceRisk") return `${signed} multiplier change`;
  if (key === "stablecoinSafety") return `${formatSignedPysDelta(value)} total change (heuristic)`;
  return `${signed} rank places (heuristic)`;
}

export function formatEvidenceCompleteness(value: number): string {
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}% evidence`;
}

export const YIELD_OPPORTUNITY_CLASS_LABELS: Record<YieldOpportunityClass, string> = {
  lending: "Lending market",
  "fixed-yield": "Fixed yield",
  "structured-tranche": "Structured tranche",
};

export const YIELD_OPPORTUNITY_EVIDENCE_LABELS: Record<YieldOpportunityCriticalEvidence, string> = {
  "venue-review": "venue review",
  "market-size": "market size",
  "market-status": "market status",
};

export function formatSignedPysDelta(delta: number): string {
  if (!Number.isFinite(delta)) return "";
  const rounded = Math.abs(delta) >= 10 ? delta.toFixed(1) : delta.toFixed(2);
  const sign = delta > 0 ? "+" : delta < 0 ? "" : "+";
  return `${sign}${rounded} PYS`;
}

export interface PysNeutralizeInput {
  apy30d: number;
  safetyScore: number | null;
  apyVarianceScore: number | null;
  scalingFactor: number;
  benchmarkRate: number | null;
  usdBenchmarkRate: number | null;
  sourceRiskPenalty: number;
}

export function buildPysNeutralizeInput(params: {
  apy30d: number;
  safetyScore: number | null;
  scalingFactor: number;
  benchmarkSpread: number | null;
  hurdleRebase: number;
  sourceRiskPenalty: number;
  sustainabilityMult: number | null;
}): PysNeutralizeInput {
  const benchmarkRate = params.benchmarkSpread === null ? null : params.apy30d - params.benchmarkSpread;
  return {
    apy30d: params.apy30d,
    safetyScore: params.safetyScore,
    apyVarianceScore:
      params.sustainabilityMult == null ? null : Math.max(0, Math.min(1, 1 - params.sustainabilityMult)),
    scalingFactor: params.scalingFactor,
    benchmarkRate,
    usdBenchmarkRate: benchmarkRate === null ? null : benchmarkRate + params.hurdleRebase,
    sourceRiskPenalty: params.sourceRiskPenalty,
  };
}

// WHY: per-factor attribution via neutralize-and-rescore (see Presentation Boundaries
// in docs/yield-intelligence.md). Deltas are not strictly additive.
export function neutralizePysFactorAndRescore(
  actualScore: number,
  factor: "sourceRisk" | "safety" | "sustainability",
  components: PysNeutralizeInput,
): number {
  const neutralized: PysNeutralizeInput = { ...components };
  switch (factor) {
    case "sourceRisk":
      neutralized.sourceRiskPenalty = 1;
      break;
    case "safety":
      neutralized.safetyScore = 100;
      break;
    case "sustainability":
      neutralized.apyVarianceScore = 0;
      break;
  }
  return actualScore - computePYS(neutralized);
}

/** Smallest PYS cost named on a row; smaller drags stay in the breakdown popover. */
const PYS_ROW_DRAG_MIN_POINTS = 5;

export interface PysRowDrag {
  label: "stability" | "source risk";
  points: number;
}

/**
 * Stability and source-risk costs of at least PYS_ROW_DRAG_MIN_POINTS, largest
 * first. Safety is left out: it has its own column, and neutralizing it
 * saturates almost every score.
 */
export function selectPysRowDrags(score: number | null, components: PysNeutralizeInput): PysRowDrag[] {
  if (score === null || !Number.isFinite(score)) return [];
  const drags: PysRowDrag[] = [
    { label: "stability", points: Math.round(neutralizePysFactorAndRescore(score, "sustainability", components)) },
    { label: "source risk", points: Math.round(neutralizePysFactorAndRescore(score, "sourceRisk", components)) },
  ];
  return drags
    .filter((drag) => drag.points <= -PYS_ROW_DRAG_MIN_POINTS)
    .sort((a, b) => a.points - b.points);
}

export interface YieldRankChangeChipDisplay {
  arrow: string;
  colorClass: string;
  signedRank: string;
  short: string;
  long: string;
  pysDeltaLabel: string | null;
}

export const MORPHO_NET_YIELD_REASON_LABEL = "Morpho net APY preferred";

export const YIELD_DECISION_REASON_LABELS: Record<YieldDecisionReasonCode, string> = {
  "best-by-confidence-and-apy": "Best confidence-adjusted yield",
  "deterministic-preferred": "Deterministic source preferred",
  "curated-over-discovered": "Curated source preferred",
  "tier-preference": "Higher source tier",
  "tvl-floor": "Meets TVL floor",
  "freshness-tiebreaker": "Freshness tiebreaker",
  fallback: "Fallback source",
  "no-alternatives": "No retained alternatives",
};

export const YIELD_DECISION_REJECTION_REASON_LABELS: Record<YieldDecisionRejectionReasonCode, string> = {
  thinner: "thinner venue",
  stale: "stale observation",
  "lower-confidence": "lower confidence",
  "rewards-only": "rewards-heavy APY",
  smaller: "smaller venue",
  unspecified: "not selected",
};

// WHY: returns null when the delta is too small to be meaningful (gates leaderboard
// chip render). |pysDelta| >= 1 mirrors the published rank-attribution threshold.
export function buildRankChangeChipDisplay(
  attribution: YieldRankChangeAttribution | null | undefined,
): YieldRankChangeChipDisplay | null {
  if (!attribution) return null;
  const { rankDelta, pysDelta, primaryDriver } = attribution;
  if (rankDelta == null || primaryDriver == null || Math.abs(pysDelta ?? 0) < 1) return null;
  const driver = YIELD_RANK_CHANGE_DRIVER_LABELS[primaryDriver];
  if (!driver) return null;
  const arrow = rankDelta > 0 ? "▲" : rankDelta < 0 ? "▼" : "■";
  const colorClass =
    rankDelta > 0
      ? "text-state-positive"
      : rankDelta < 0
        ? "text-state-danger"
        : "text-muted-foreground";
  const signedRank = rankDelta > 0 ? `+${rankDelta}` : rankDelta < 0 ? `-${Math.abs(rankDelta)}` : "0";
  return {
    arrow,
    colorClass,
    signedRank,
    short: driver.short,
    long: driver.long,
    pysDeltaLabel: pysDelta != null ? formatSignedPysDelta(pysDelta) : null,
  };
}
