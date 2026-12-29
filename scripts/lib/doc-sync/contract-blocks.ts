import {
  CIRCUIT_OPEN_THRESHOLD,
  CIRCUIT_PROBE_INTERVAL_SEC,
  FEEDBACK_RATE_LIMIT_MAX_SUBMISSIONS,
  FEEDBACK_RATE_LIMIT_WINDOW_SEC,
} from "@shared/lib/ops-limits";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { DATA_SURFACE_DESCRIPTORS } from "@shared/lib/data-surface-descriptors";
import { getPublicProducerGraceBudget, MINT_BURN_PUBLIC_FRESHNESS_DEGRADED_RATIO, PUBLIC_PRODUCER_INTERVAL_SEC } from "@shared/lib/public-health";
import { THREAT_BAND_HEX } from "@shared/lib/classification";
import { CEMETERY_RECORDED_AT_DESCRIPTION } from "@shared/lib/cemetery-merged";
import {
  DEPEG_EXTREME_MOVE_BPS,
  DEPEG_PRIMARY_PRICE_MAX_AGE_SEC,
  DEPEG_THRESHOLD_BPS,
  DEPEG_THRESHOLD_BPS_NON_USD,
} from "@shared/lib/depeg-config";
import {
  DEPEG_CONFIRMATION_SUPPLY_THRESHOLD,
  DEPEG_PENDING_EXPIRY_SEC,
  DEPEG_PENDING_MIN_AGE_SEC,
  DEPEG_SECONDARY_THRESHOLD_RATIO,
  DEX_FRESHNESS_SEC,
  DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD,
} from "@shared/lib/depeg-operational-config";
import { DEWS_SIGNAL_WEIGHTS, DEWS_THREAT_BANDS } from "@shared/lib/dews-config";
import {
  DURABILITY_COMPONENT_WEIGHTS,
  LIQUIDITY_SCORE_WEIGHTS,
} from "@shared/lib/liquidity-score-weights";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { PSI_COMPONENT_LIMITS } from "@shared/lib/psi-policy";
import {
  PYS_APY_SANITY_MAX,
  PYS_BENCHMARK_SPREAD_WEIGHT,
  PYS_DEFAULT_SAFETY_SCORE,
  PYS_MAX_SOURCE_RISK_PENALTY,
  PYS_RISK_PENALTY_EXPONENT,
  PYS_RISK_PENALTY_FLOOR,
  PYS_SUSTAINABILITY_FLOOR,
} from "@shared/lib/yield-scoring";
import { EXIT_ROUTE_SCORING_TABLES } from "@shared/lib/exit-route-scoring";
import { ENDPOINT_DEFINITIONS } from "@shared/lib/api-endpoints/definitions";
import { DYNAMIC_ENDPOINT_DESCRIPTORS } from "@shared/lib/api-endpoints/dynamic";
import { DYNAMIC_API_PATHS } from "@shared/lib/api-endpoints/paths";
import { QUALITY_MULTIPLIERS } from "@shared/lib/dex-quality-multipliers";
import { FRESHNESS_RATIOS, getCacheHealthyMaxRatio, getCacheRatioThresholds, STATUS_BLACKLIST_THRESHOLDS } from "@shared/lib/status-thresholds";
import { METHODOLOGY_LANES } from "@shared/lib/methodology-versions/metadata.mts";
import { getCurrentMethodologyVersionLabel } from "@shared/lib/methodology-versions/windows.generated";
import { read } from "./shared";
import { parseMarkdownSections } from "../doc-markdown.mts";
import { assignmentKey, buildAssignmentMap, parseAssignments } from "../wrangler-toml.mjs";

export interface DocContractBlock {
  readonly id: string;
  readonly file: string;
  readonly value: string;
}

export interface DocContractRegion {
  readonly id: string;
  readonly file: string;
  readonly startMarker: string;
  readonly endMarker: string;
  readonly expected: string;
}

export interface DocContractDrift {
  readonly file: string;
  readonly id: string;
  readonly expected: string;
  readonly found: string | null;
}

import { docContractEndMarker, docContractStartMarker } from "../doc-markers.mts";
export { docContractEndMarker, docContractStartMarker };

export function renderDocContractBlock(block: DocContractBlock): string {
  return `${docContractStartMarker(block.id)}${block.value}${docContractEndMarker(block.id)}`;
}

function percentage(fraction: number): string {
  return `${fraction * 100}%`;
}

function minutes(seconds: number): string {
  return `${seconds} (${seconds / 60} min)`;
}

function bps(basisPoints: number): string {
  return `${basisPoints} (${basisPoints / 100}%)`;
}

function integer(value: number): string {
  return value.toLocaleString("en-US");
}

const methodologyBlocks: readonly DocContractBlock[] = METHODOLOGY_LANES.flatMap((lane) =>
  lane.documents.map(({ key, doc }) => ({
    id: `methodology-version-${key}`,
    file: doc,
    value: `\`${getCurrentMethodologyVersionLabel(lane.key)}\``,
  })),
);

const v10Policy = V9_CANDIDATE_POLICY_V1.policy.semantic;
const v10Formula = v10Policy.formula;
const pillarOrder = ["backing", "exit", "control"] as const;
const displayGrade = (grade: string) => grade.replace("-", "−");
const percentOfBps = (value: number) => `${value / 100}%`;

function gradeBands(): string {
  const thresholds = [...v10Formula.gradeThresholds].sort((left, right) => right.minScore - left.minScore);
  return `**${thresholds.map(({ grade, minScore }, index) =>
    `${displayGrade(grade)} ${minScore}–${index === 0 ? 100 : thresholds[index - 1].minScore - 1}`).join("; ")}**`;
}

function onlyTrackRecordCeiling(): { maxMonthsExclusive: number; limit: number } {
  if (v10Formula.trackRecordCeilings.length !== 1) throw new Error("report-cards: expected one track-record ceiling");
  return v10Formula.trackRecordCeilings[0];
}

const reportCardBlocks: readonly DocContractBlock[] = [
  {
    id: "report-cards-active-model",
    file: "docs/report-cards.md",
    value: `\`v${SAFETY_SCORE_METHODOLOGY_VERSION.split(".")[0]}\``,
  },
  ...Object.entries(v10Formula.pillarWeights).map(([pillar, weight]) => ({
    id: `report-cards-${pillar}-pillar-weight`,
    file: "docs/report-cards.md",
    value: percentage(weight),
  })),
  ...([
    ["report-cards-unknown-quality-c", pillarOrder.map((pillar) => v10Policy.unknownQuality[pillar].C).join("/")],
    ["report-cards-unknown-quality-u", pillarOrder.map((pillar) => v10Policy.unknownQuality[pillar].U).join("/")],
    ["report-cards-pillar-weight-triplet", pillarOrder.map((pillar) => Math.round(v10Formula.pillarWeights[pillar] * 100)).join("/")],
    ["report-cards-compensability", `\`Q = m + ${v10Formula.compensabilityHeadroom} × tanh((M − m)/${v10Formula.compensabilityHeadroom})\``],
    ["report-cards-peg-exponent", String(v10Formula.pegExponent).replace(/^0\./, ".")],
    ["report-cards-grade-bands", gradeBands()],
    ["report-cards-active-depeg-caps", [...v10Formula.activeDepegCaps]
      .sort((left, right) => left.minimumBps - right.minimumBps)
      .map(({ minimumBps, limit }) => `≥${percentOfBps(minimumBps)}→${limit}`).join("/")],
    ["report-cards-track-record-ceiling", `known age<${onlyTrackRecordCeiling().maxMonthsExclusive}m→${onlyTrackRecordCeiling().limit}`],
    ["report-cards-speculative-credit-limit", `speculative-credit→${v10Formula.speculativeCreditResidualLimit}`],
    ["report-cards-realized-loss-limits", `≥25%→${v10Formula.realizedHolderLoss.initialLimits.severe}, ≥1%→${v10Formula.realizedHolderLoss.initialLimits.offPeg}`],
    ["report-cards-realized-loss-window", `held${v10Formula.realizedHolderLoss.holdDays}d then relaxing to100 at${v10Formula.realizedHolderLoss.holdDays + v10Formula.realizedHolderLoss.recoveryDays}d`],
  ] as const).map(([id, value]) => ({ id, file: "docs/report-cards.md", value })),
];

const psiBlocks: readonly DocContractBlock[] = [
  ["psi-severity-range", `0–${PSI_COMPONENT_LIMITS.severity}`],
  ["psi-breadth-range", `0–${PSI_COMPONENT_LIMITS.breadth}`],
  ["psi-stress-breadth-range", `0–${PSI_COMPONENT_LIMITS.stressBreadth}`],
  ["psi-trend-range", `−${PSI_COMPONENT_LIMITS.trend} to +${PSI_COMPONENT_LIMITS.trend}`],
].map(([id, value]) => ({ id, file: "docs/stability-index.md", value }));

const yieldBlocks: readonly DocContractBlock[] = [
  {
    id: "yield-pys-formula",
    file: "docs/yield-intelligence.md",
    value: [
      "\n```",
      "benchmarkSpread     = apy30d - benchmarkRate",
      "hurdleRebase        = usdBenchmarkRate - benchmarkRate          (0 for USD-currency rows or either missing rate)",
      `effectiveYield      = max(0, apy30d + benchmarkSpread * ${PYS_BENCHMARK_SPREAD_WEIGHT} + hurdleRebase)`,
      `sourceRiskPenalty   = clamp(sourceRisk.sourceRiskPenalty ?? 1, 1, ${PYS_MAX_SOURCE_RISK_PENALTY})`,
      "rowUtility          = effectiveYield / sourceRiskPenalty",
      `riskPenalty         = max(${PYS_RISK_PENALTY_FLOOR}, (101 - safetyScore) / 20)`,
      `yieldEfficiency     = rowUtility / (riskPenalty ^ ${PYS_RISK_PENALTY_EXPONENT})`,
      `sustainabilityMult  = max(${PYS_SUSTAINABILITY_FLOOR}, 1.0 - apyVarianceScore)           (unavailable when variance is unmeasured)`,
      "PYS                 = clamp(round(yieldEfficiency * sustainabilityMult * scalingFactor), 0, 100)",
      "```\n",
    ].join("\n"),
  },
  { id: "yield-pys-apy-sanity-max", file: "docs/yield-intelligence.md", value: `\`PYS_APY_SANITY_MAX\` (${PYS_APY_SANITY_MAX})` },
  { id: "yield-pys-default-safety", file: "docs/yield-intelligence.md", value: `\`PYS_DEFAULT_SAFETY_SCORE\` (${PYS_DEFAULT_SAFETY_SCORE})` },
];

const titleCase = (key: string) => key.replace(/([A-Z])/g, " $1").replace(/^./, (first) => first.toUpperCase());

const exitBlocks: readonly DocContractBlock[] = [{
  id: "exit-route-scoring-constants",
  file: "docs/redemption-backstops.md",
  value: [
    "\n| Component | Weight |",
    "| --- | ---: |",
    ...Object.entries(EXIT_ROUTE_SCORING_TABLES.componentWeights).map(([key, weight]) => `| ${titleCase(key)} | ${percentage(weight)} |`),
    "",
    `Same-notional requests use the $${EXIT_ROUTE_SCORING_TABLES.request.notionalGridUsd.map((usd) => usd >= 1_000_000 ? `${usd / 1_000_000}M` : `${usd / 1_000}K`).join("/$")} grid `
      + `(reference $${EXIT_ROUTE_SCORING_TABLES.request.referenceNotionalUsd / 1_000_000}M), at most ${EXIT_ROUTE_SCORING_TABLES.request.maxCostBps} bps all-in cost `
      + `and a ${EXIT_ROUTE_SCORING_TABLES.request.settlementHorizonSec}-second settlement horizon. `
      + `Route-family caps: ${Object.entries(EXIT_ROUTE_SCORING_TABLES.routeFamilyCaps).map(([family, cap]) => `\`${family.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}\` ${cap}`).join(", ")}; `
      + `unbounded physical delivery caps at ${EXIT_ROUTE_SCORING_TABLES.unboundedDeliveryCap}.\n`,
  ].join("\n"),
}];

/** Each documented multiplier row binds to one or more equal-valued source keys. */
const QUALITY_MULTIPLIER_ROWS: readonly (readonly [id: string, keys: readonly string[]])[] = [
  ["curve-stableswap-high-a", ["curve-stableswap-high-a"]],
  ["curve-stableswap", ["curve-stableswap"]],
  ["curve-cryptoswap", ["curve-cryptoswap"]],
  ["uniswap-v3-1bp", ["uniswap-v3-1bp"]],
  ["uniswap-v3-5bp", ["uniswap-v3-5bp"]],
  ["uniswap-v3-30bp", ["uniswap-v3-30bp"]],
  ["fluid-dex", ["fluid-dex"]],
  ["aerodrome-stable", ["aerodrome-stable", "aero-stable"]],
  ["aerodrome-volatile", ["aerodrome-volatile", "aero-volatile"]],
  ["balancer-stable", ["balancer-stable"]],
  ["balancer-weighted", ["balancer-weighted"]],
  ["raydium-clmm", ["raydium-clmm"]],
  ["raydium-amm", ["raydium-amm"]],
  ["orca-whirlpool", ["orca-whirlpool"]],
  ["meteora-dlmm", ["meteora-dlmm"]],
  ["pancakeswap-v3-1bp", ["pancakeswap-v3-1bp"]],
  ["pancakeswap-v3-5bp", ["pancakeswap-v3-5bp"]],
  ["pancakeswap-v3-25bp", ["pancakeswap-v3-25bp"]],
  ["pancakeswap-v3-30bp", ["pancakeswap-v3-30bp"]],
  ["pancakeswap-v3-100bp", ["pancakeswap-v3-100bp"]],
  ["aerodrome-slipstream-1bp", ["aerodrome-slipstream-1bp", "aero-slipstream-1bp"]],
  ["aerodrome-slipstream-5bp", ["aerodrome-slipstream-5bp", "aero-slipstream-5bp"]],
  ["aerodrome-slipstream-30bp", ["aerodrome-slipstream-30bp", "aerodrome-slipstream-100bp", "aero-slipstream-30bp", "aero-slipstream-100bp"]],
  ["velodrome-slipstream-1bp", ["velodrome-slipstream-1bp"]],
  ["velodrome-slipstream-5bp", ["velodrome-slipstream-5bp"]],
  ["velodrome-slipstream-30bp", ["velodrome-slipstream-30bp", "velodrome-slipstream-100bp"]],
  ["generic", ["generic"]],
];

function qualityMultiplier(keys: readonly string[]): string {
  const values = new Set(keys.map((key) => {
    const value = QUALITY_MULTIPLIERS[key];
    if (value === undefined) throw new Error(`QUALITY_MULTIPLIERS: missing ${key}`);
    return value;
  }));
  if (values.size !== 1) throw new Error(`QUALITY_MULTIPLIERS: documented row ${keys.join(", ")} has diverging values`);
  const [value] = values;
  return `${Number.isInteger(value) ? value.toFixed(1) : value}x`;
}

const qualityMultiplierBlocks: readonly DocContractBlock[] = QUALITY_MULTIPLIER_ROWS.map(([id, keys]) => ({
  id: `liquidity-quality-${id}`,
  file: "docs/dex-liquidity.md",
  value: qualityMultiplier(keys),
}));

const ADMIN_REFERENCE = "docs/api-reference-admin.md";

function dynamicAdminRoutes(): string[] {
  return DYNAMIC_ENDPOINT_DESCRIPTORS.filter((descriptor) => descriptor.adminRequired).flatMap((descriptor) => {
    const template = Object.values(DYNAMIC_API_PATHS).find(({ pattern }) => pattern.source === descriptor.pattern.source)?.template;
    if (!template) throw new Error(`admin route index: no path template for ${descriptor.key}`);
    return descriptor.methods.map((method) => `${method} ${template}`);
  });
}

/** Every admin route links to its documented heading; an undocumented route fails generation. */
const adminRouteIndexCache = new Map<string, string>();

function renderAdminRouteIndex(document: string): string {
  const cached = adminRouteIndexCache.get(document);
  if (cached !== undefined) return cached;
  const { lines, sections } = parseMarkdownSections(document);
  const headings = [...sections].flatMap(([id, range]) => {
    const route = /^###\s+`([A-Z]+ \/[^`]*)`\s*$/.exec(lines[range.startLine])?.[1];
    return route ? [[route, id] as const] : [];
  });
  const routes = [
    ...ENDPOINT_DEFINITIONS.filter((endpoint) => endpoint.adminRequired)
      .flatMap((endpoint) => endpoint.methods.map((method) => `${method} ${endpoint.path}`)),
    ...dynamicAdminRoutes(),
  ].sort((left, right) => left.split(" ")[1].localeCompare(right.split(" ")[1]) || left.localeCompare(right));
  const index = `\n${routes.map((route) => {
    const matches = headings.filter(([heading]) => heading === route || heading.startsWith(`${route}?`));
    if (matches.length === 0) throw new Error(`${ADMIN_REFERENCE}: no ### \`${route}\` heading for admin route`);
    return `- ${matches.map(([heading, id]) => `[${heading}](#${id})`).join(" · ")}`;
  }).join("\n")}\n`;
  adminRouteIndexCache.set(document, index);
  return index;
}


const depegBlocks: readonly DocContractBlock[] = [
  ["depeg-threshold-usd", bps(DEPEG_THRESHOLD_BPS)],
  ["depeg-threshold-non-usd", bps(DEPEG_THRESHOLD_BPS_NON_USD)],
  ["depeg-confirmation-supply", `$${integer(DEPEG_CONFIRMATION_SUPPLY_THRESHOLD)}`],
  ["depeg-pending-min-age", minutes(DEPEG_PENDING_MIN_AGE_SEC)],
  ["depeg-pending-expiry", minutes(DEPEG_PENDING_EXPIRY_SEC)],
  ["depeg-secondary-threshold-ratio", DEPEG_SECONDARY_THRESHOLD_RATIO.toFixed(1)],
  ["depeg-primary-price-max-age", minutes(DEPEG_PRIMARY_PRICE_MAX_AGE_SEC)],
  ["depeg-extreme-move", bps(DEPEG_EXTREME_MOVE_BPS)],
  ["depeg-dex-freshness", minutes(DEX_FRESHNESS_SEC)],
  ["depeg-dex-min-tvl", integer(DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD)],
].map(([id, value]) => ({ id, file: "docs/depeg-detection.md", value }));

const dewsSignalBlocks: readonly DocContractBlock[] = Object.entries(DEWS_SIGNAL_WEIGHTS).map(([key, weight]) => ({
  id: `dews-${key}-weight`,
  file: "docs/dews.md",
  value: weight.toFixed(2),
}));

let threatBandLower = 0;
const dewsThreatBandBlocks: DocContractBlock[] = [];
for (const band of DEWS_THREAT_BANDS) {
  const range = band.upper === 100 ? `${threatBandLower}-100` : `${threatBandLower}-${band.upper}`;
  dewsThreatBandBlocks.push(
    { id: `dews-${band.band.toLowerCase()}-range`, file: "docs/dews.md", value: range },
    { id: `dews-${band.band.toLowerCase()}-label`, file: "docs/dews.md", value: `**${band.band}**` },
    { id: `dews-${band.band.toLowerCase()}-hex`, file: "docs/dews.md", value: `\`${THREAT_BAND_HEX[band.band]}\`` },
  );
  threatBandLower = band.upper + 1;
}

const liquidityBlocks: readonly DocContractBlock[] = [
  ...LIQUIDITY_SCORE_WEIGHTS.map((component) => ({
    id: `liquidity-${component.key}-weight`,
    file: "docs/dex-liquidity.md",
    value: percentage(component.weight),
  })),
  ...Object.entries(DURABILITY_COMPONENT_WEIGHTS).map(([component, weight]) => ({
    id: `liquidity-durability-${component}-weight`,
    file: "docs/dex-liquidity.md",
    value: percentage(weight),
  })),
];

const workerLimitBlocks: readonly DocContractBlock[] = [
  {
    id: "worker-feedback-rate-limit",
    file: "docs/worker-and-api-limits.md",
    value: `\`${FEEDBACK_RATE_LIMIT_MAX_SUBMISSIONS} submissions / ${FEEDBACK_RATE_LIMIT_WINDOW_SEC / 60} minutes\` per salted IP hash`,
  },
  {
    id: "worker-circuit-breaker-limit",
    file: "docs/worker-and-api-limits.md",
    value: `opens after \`${CIRCUIT_OPEN_THRESHOLD}\` consecutive failures, probes every \`${CIRCUIT_PROBE_INTERVAL_SEC / 60} minutes\``,
  },
];

const apiMetaBlocks: readonly DocContractBlock[] = [
  ["stablecoins", API_FRESHNESS_MAX_AGE_SEC.stablecoins],
  ["chains", API_FRESHNESS_MAX_AGE_SEC.chains],
  ["usds-status", API_FRESHNESS_MAX_AGE_SEC.usdsStatus],
  ["yield-rankings", API_FRESHNESS_MAX_AGE_SEC.yieldRankings],
].map(([route, value]) => ({
  id: `api-meta-${route}-max-age`,
  file: "docs/api-reference.md",
  value: String(value),
}));

const statusBlocks: readonly DocContractBlock[] = [
  {
    id: "status-blacklist-recent-watch-threshold",
    file: "docs/status-dashboard.md",
    value: String(STATUS_BLACKLIST_THRESHOLDS.missingRecentWatch),
  },
];

const hours = (sec: number) => `${sec / 3_600}h`;
const shortMinutes = (sec: number) => `${sec / 60}m`;
const yieldBands = getCacheRatioThresholds("yield-data");
const yieldBudget = DATA_SURFACE_DESCRIPTORS.yieldRankings.endpointMaxAgeSec;
const safetyInterval = CRON_INTERVALS["compute-safety-score-v9"];
const consumerBudget = hours(2 * safetyInterval);
const safetyEndpointSec = DATA_SURFACE_DESCRIPTORS.reportCards.endpointMaxAgeSec;
const mintBurnEndpointSec = API_FRESHNESS_MAX_AGE_SEC.mintBurnFlows;
const mintBurnProducer = getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.mintBurn);
const safetyProducer = getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.safetyScores);

const freshnessBlocks: readonly DocContractBlock[] = [
  {
    id: "yield-publication-freshness-bands",
    file: "docs/yield-intelligence-operations.md",
    value: `fresh through ${integer(yieldBudget * yieldBands.degraded)} seconds, degraded through ${integer(yieldBudget * yieldBands.stale)} seconds, then stale.`,
  },
  {
    id: "status-yield-cache-ratios",
    file: "docs/status-dashboard.md",
    value: `\`>${yieldBands.degraded}x\` degraded / \`>${yieldBands.stale}x\` stale`,
  },
  {
    id: "status-yield-healthy-max-ratio",
    file: "docs/status-dashboard.md",
    value: `\`healthyMaxRatio\` is \`${FRESHNESS_RATIOS.DEGRADED}\` by default and \`${getCacheHealthyMaxRatio("yield-data")}\` for \`yield-data\``,
  },
  {
    id: "status-safety-cadence",
    file: "docs/status-dashboard.md",
    value: `(${integer(safetyInterval)}-second cadence)`,
  },
  {
    id: "flow-safety-consumer-budget",
    file: "docs/data-flow-map.md",
    value: `past the ${consumerBudget} consumer budget`,
  },
  {
    id: "flow-safety-endpoint-band",
    file: "docs/data-flow-map.md",
    value: `(${FRESHNESS_RATIOS.DEGRADED}× the ${hours(safetyEndpointSec)} endpoint budget, ${hours(FRESHNESS_RATIOS.DEGRADED * safetyEndpointSec)})`,
  },
  {
    id: "detail-safety-consumer-budget",
    file: "docs/stablecoin-detail-page.md",
    value: `${consumerBudget} consumer budget`,
  },
  {
    id: "dependency-safety-polling",
    file: "docs/dependency-map.md",
    value: `${safetyInterval / 60}-minute \`staleTime\` and ${(2 * safetyInterval) / 60}-minute \`refetchInterval\`.`,
  },
  {
    id: "status-mint-burn-public-freshness",
    file: "docs/status-dashboard.md",
    value: `fresh through ${hours(mintBurnEndpointSec)} and degraded through ${hours(mintBurnEndpointSec * MINT_BURN_PUBLIC_FRESHNESS_DEGRADED_RATIO)}. `
      + `Public producer status is Delayed after ${shortMinutes(mintBurnProducer.delayedAfterSec)}, Degraded after ${hours(mintBurnProducer.degradedAfterSec)} and outage after ${hours(mintBurnProducer.outageAfterSec)}.`,
  },
  {
    id: "status-mint-burn-sync-window",
    file: "docs/status-dashboard.md",
    value: `keys off the critical-lane sync age against a \`${shortMinutes(mintBurnEndpointSec)}\` window (\`${mintBurnEndpointSec / PUBLIC_PRODUCER_INTERVAL_SEC.mintBurn} * expectedIntervalSec\`): \`fresh\` ≤ \`${shortMinutes(mintBurnEndpointSec)}\`, \`degraded\` ≤ \`${shortMinutes(mintBurnEndpointSec * MINT_BURN_PUBLIC_FRESHNESS_DEGRADED_RATIO)}\` (${MINT_BURN_PUBLIC_FRESHNESS_DEGRADED_RATIO}x), \`stale\` beyond.`,
  },
  {
    id: "status-safety-raw-stale-public-outage",
    file: "docs/status-dashboard.md",
    value: `the shared Safety Score publication floor is \`stale\` (raw stale starts beyond ${safetyProducer.degradedAfterSec / PUBLIC_PRODUCER_INTERVAL_SEC.safetyScores} producer intervals, ${hours(safetyProducer.degradedAfterSec)}; public Safety outage starts beyond ${safetyProducer.outageAfterSec / PUBLIC_PRODUCER_INTERVAL_SEC.safetyScores} intervals, ${hours(safetyProducer.outageAfterSec)})`,
  },
];

export const DOC_CONTRACT_BLOCKS: readonly DocContractBlock[] = [
  ...methodologyBlocks,
  ...reportCardBlocks,
  ...psiBlocks,
  ...yieldBlocks,
  ...exitBlocks,
  ...qualityMultiplierBlocks,
  ...depegBlocks,
  ...dewsSignalBlocks,
  ...dewsThreatBandBlocks,
  ...liquidityBlocks,
  ...workerLimitBlocks,
  ...apiMetaBlocks,
  ...statusBlocks,
  ...freshnessBlocks,
  {
    id: "pricing-aggregate-dex-suppression",
    file: "docs/pricing-pipeline.md",
    value: "the aggregate is withheld once an overlapping protocol candidate passes registry, freshness, price and TVL checks, even when every lane then fails corroboration.",
  },
  {
    id: "depeg-confirm-required-direction",
    file: "docs/depeg-detection.md",
    value: "`confirm_required` direction changes keep the old-direction lifecycle open",
  },
  {
    id: "cemetery-recorded-at-description",
    file: "docs/cemetery-and-compare.md",
    value: CEMETERY_RECORDED_AT_DESCRIPTION,
  },
];

/** The example selects the shared runtime controls, not routes, secrets or bindings. */
function renderWorkerRuntimeSnippet(toml: string): string {
  const config = buildAssignmentMap(parseAssignments(toml));
  const field = (section: string, key: string) => {
    const value = config.get(assignmentKey(section, key));
    if (value === undefined) throw new Error(`worker/wrangler.toml: missing runtime configuration ${section}.${key}`);
    return `${key} = ${value}`;
  };
  return [
    "\n```toml",
    ...["compatibility_date", "compatibility_flags", "workers_dev", "preview_urls", "minify", "keep_names", "upload_source_maps"].map((key) => field("root", key)),
    "", "[limits]", field("limits", "cpu_ms"),
    "", "[observability]", field("observability", "enabled"), field("observability", "head_sampling_rate"),
    "", "[observability.logs]", field("observability.logs", "enabled"), field("observability.logs", "invocation_logs"),
    "```\n",
  ].join("\n");
}

export function getDocContractRegions(readDocument: typeof read = read): DocContractRegion[] {
  return [...DOC_CONTRACT_BLOCKS, {
    id: "worker-runtime-limits",
    file: "docs/worker-infrastructure.md",
    value: renderWorkerRuntimeSnippet(readDocument("worker/wrangler.toml")),
  }, {
    id: "admin-route-index",
    file: ADMIN_REFERENCE,
    value: renderAdminRouteIndex(readDocument(ADMIN_REFERENCE)),
  }].map((block) => ({
    id: block.id,
    file: block.file,
    startMarker: docContractStartMarker(block.id),
    endMarker: docContractEndMarker(block.id),
    expected: renderDocContractBlock(block),
  }));
}

export function findDocContractDrift(
  readDocument: (file: string) => string,
  regions: readonly DocContractRegion[] = getDocContractRegions(readDocument),
): DocContractDrift[] {
  const documents = new Map<string, string>();
  const drift: DocContractDrift[] = [];

  for (const region of regions) {
    const document = documents.get(region.file) ?? readDocument(region.file);
    documents.set(region.file, document);
    const start = document.indexOf(region.startMarker);
    const end = document.indexOf(region.endMarker, Math.max(0, start));
    const uniqueMarkers = document.indexOf(region.startMarker, start + 1) === -1
      && document.indexOf(region.endMarker) === end
      && document.indexOf(region.endMarker, end + 1) === -1;
    const found = start >= 0 && end >= start && uniqueMarkers
      ? document.slice(start, end + region.endMarker.length)
      : null;
    if (found !== region.expected) {
      drift.push({ file: region.file, id: region.id, expected: region.expected, found });
    }
  }

  return drift;
}

export function replaceDocContractRegions(document: string, regions: readonly DocContractRegion[]): string {
  const drift = findDocContractDrift(() => document, regions);
  for (const region of drift) {
    if (region.found === null) throw new Error(`${region.file}: expected exactly one complete ${region.id} block`);
    document = document.replace(region.found, () => region.expected);
  }
  return document;
}
