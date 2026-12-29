import { afterEach, describe, expect, it, vi } from "vitest";
import { getEndpointRequiredKeyPlans, getPublicApiAccess } from "@shared/lib/api-endpoints/validation";
import { PUBLIC_API_CONTRACT_VERSION } from "@shared/lib/public-api-contract";
import { renderSafetyBadgeSvg } from "@shared/lib/safety-badge-svg";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  normalizeAddressForChainlessLookup,
  normalizeDeploymentAddress,
  parseContractTuple,
  resolveDeploymentChainId,
} from "@shared/lib/deployment-resolver";
import { computeDdrManifestBasePayloadHash } from "@shared/lib/depeg-resolver/public-contract";
import { DDR_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/depeg-resolver.generated";
import { DDR_SNAPSHOT_CACHE_GENERATION } from "@shared/lib/methodology-versions/depeg-resolver-constants";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { WORKER_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  ComplianceCoinResponseSchema,
  ComplianceListResponseSchema,
} from "@shared/types/compliance-api";
import { DdrResponseSchema } from "@shared/types/depeg-resolver";
import { ResolveResponseSchema } from "@shared/types/resolve";
import { RiskCheckResponseSchema } from "@shared/types/risk-check";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createEdgeCacheContext } from "../../handlers/http/edge-cache";
import { evaluateAccessGate, isMcpPlanDeniedResponse } from "../../handlers/http/gates";
import type { AuthenticatedApiKey } from "../../lib/api-key-core";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "../../lib/safety-score-v9/publication-health";
import { makeReportCardsV9Response } from "../../test-helpers/report-cards-v9";
import {
  buildComplianceFreshness,
  evaluateComplianceDependency,
  handleCompliance,
  handleComplianceCoin,
  resolveGeniusUpdatedAtSec,
  resolveMicaUpdatedAtSec,
} from "../compliance";
import { handleSafetyBadge, resetBadgeLogoCacheForTest } from "../badge";
import { checkMcpRestPathAccess, handleMcp } from "../mcp";
import { projectDependencyScenariosResponse } from "../mcp-projections";
import { partitionFailureScenarioDossiers } from "@shared/lib/failure-scenarios";
import { handleResolve, resolveContractDeployment } from "../resolve";
import { handleRiskCheck } from "../risk-check";
import { buildDdrBlock, buildLiquidityBlock, buildPegBlock } from "../risk-check-assembly";
import { summarizeRiskCheckFreshness } from "../risk-check-dependencies";
import { resolveRoute } from "../../router";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import { makeClockedCurveNavPayload, queryRows } from "./p4-route-response.test-support";

const API = "https://api.pharos.watch/api";
const rpc = (id: number | null, method: string, params?: unknown) => ({ jsonrpc: "2.0", ...(id != null ? { id } : {}), method, ...(params !== undefined ? { params } : {}) });
const toolCall = (id: number, name: string, args: Record<string, unknown> = {}) => rpc(id, "tools/call", { name, arguments: args });
const hdr = (r: Response, ...ks: string[]) => ks.map((k) => r.headers.get(k));

const makeMcpKey = (overrides: Partial<AuthenticatedApiKey> = {}): AuthenticatedApiKey => ({
  id: 1, keyPrefix: "ph_t", name: "k", ownerEmail: null, tier: "standard", plan: "commercial",
  trafficClass: "external", rateLimitPerMinute: 120, monthlyRequestQuota: null, isActive: true, expiresAt: null, ...overrides,
});

const USDC_ETH = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDC_ETH_CHECKSUM = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDT_ETH = "0xdac17f958d2ee523a2206206994597c13d831ec7";

const QUALIFIERS = { provisional: true, unknownPricedWeightShare: 0.55, gradeHold: { rawGrade: "A+", heldFromGenerationId: "gen-prev" } };
function makeSafetyScoreCacheRows(nowSec: number, overrides?: { held?: boolean; buidlMode?: "post-cutover" | "pre-cutover-rated" }) {
  const base = makeReportCardsV9Response();
  const publishedAtSec = nowSec - 60;
  const asOfSec = publishedAtSec - 10;
  const resultDigest = "a".repeat(64);
  const identity = { ...base.safetyScoreIdentity, publicationGenerationId: "v9:test-gen-1" };
  const storageIdentity = {
    candidateId: "candidate-v9.0", policyVersion: identity.methodologyVersion,
    publicationGenerationId: identity.publicationGenerationId, baseInputGenerationId: identity.baseInputGenerationId,
    factSetDigest: "d".repeat(64), policyId: identity.policyId, policyDigest: identity.policyDigest,
    evaluationBuildDigest: identity.evaluationBuildDigest, resultDigest,
  };
  const scoreIndex = {
    schemaVersion: 2, safetyScoreIdentity: identity, publicationResultDigest: resultDigest, asOfSec, publishedAtSec, expectedCount: overrides?.buidlMode ? 4 : 3,
    scores: {
      "usdc-circle": { score: 88, grade: "A-", ratingStatus: "rated", partialEvidence: null, ...QUALIFIERS },
      "usdt-tether": { score: null, grade: null, ratingStatus: "pipeline-gap", partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing", "exit"], causes: ["A"] } },
      "dai-makerdao": { score: null, grade: "NR", ratingStatus: "not-rated", partialEvidence: null },
      ...(overrides?.buidlMode === "post-cutover" ? { "buidl-blackrock": { score: null, grade: "NR", ratingStatus: "not-rated", partialEvidence: null, notRatedReason: "tokenized-fund-not-graded" } }
        : overrides?.buidlMode === "pre-cutover-rated" ? { "buidl-blackrock": { score: 67, grade: "B-", ratingStatus: "rated", partialEvidence: null } } : {}),
    },
  };
  const health = overrides?.held
    ? { schemaVersion: 2, status: "held", acceptedPublicationGenerationId: identity.publicationGenerationId, acceptedAtSec: publishedAtSec, attemptedAtSec: publishedAtSec + 30, heldSinceSec: publishedAtSec + 30, reasons: [{ code: "dex-stale" }] }
    : { schemaVersion: 2, status: "current", acceptedPublicationGenerationId: identity.publicationGenerationId, acceptedAtSec: publishedAtSec, attemptedAtSec: publishedAtSec, heldSinceSec: null, reasons: [] };
  const ratings = {
    "usdc-circle": { backing: { score: 91, grade: "A" }, exit: { score: 94, grade: "A" }, control: { score: 78, grade: "B+" } },
    ...(overrides?.buidlMode === "pre-cutover-rated" ? { "buidl-blackrock": { backing: { score: 88, grade: "A+" }, exit: { score: 55, grade: "C" }, control: { score: 60, grade: "C+" } } } : {}),
  };
  return {
    score_index: stableJsonStringifyV1(scoreIndex), index_updated_at: publishedAtSec, health: stableJsonStringifyV1(health), health_updated_at: health.attemptedAtSec,
    publication_identity: JSON.stringify(storageIdentity), result_digest: resultDigest, publication_updated_at: publishedAtSec, pillar_ratings: JSON.stringify(ratings), identity, publishedAtSec,
  };
}

function makeValidRedemptionRow(stablecoinId: string, updatedAt: number, details: Record<string, unknown> = {}) {
  return {
    stablecoin_id: stablecoinId, score: 92, dex_liquidity_score: 95, access_score: 90, settlement_score: 95, execution_certainty_score: 90, capacity_score: 95, output_asset_quality_score: 95, cost_score: 90,
    route_family: "offchain-issuer", access_model: "issuer-api", settlement_model: "same-day", execution_model: "deterministic-basket", output_asset_type: "stable-single", provider: "circle-mint",
    source_mode: "static", immediate_capacity_usd: 500_000_000, immediate_capacity_ratio: 0.02, fee_bps: 0, queue_enabled: 0, updated_at: updatedAt, methodology_version: "4.0", snapshot_run_id: "run-1",
    details_json: JSON.stringify({ resolutionState: "resolved", capacityConfidence: "documented-bound", capacitySemantics: "immediate-bounded", feeConfidence: "fixed", feeModelKind: "fixed-bps", modelConfidence: "high", routeStatus: "open", routeStatusSource: "static-config", holderEligibility: "verified-customer", ...details }),
  };
}

function buildRiskCheckMockDb(nowSec: number, opts?: {
  heldSafety?: boolean; buidlMode?: "post-cutover" | "pre-cutover-rated"; missingPegAnalytics?: boolean; malformedRedemptionCoinId?: string;
  eventualOnlyRedemptionCoinId?: string; activeDdrCoinId?: string; ddrErratum?: boolean; stablecoinsAgeSec?: number; redemptionAgeSec?: number;
  dewsAgeSec?: number; malformedStablecoinEntry?: boolean; nullStablecoinPriceFor?: string; activeDepegRows?: Record<string, unknown>[]; dexRowOverrides?: Record<string, Record<string, unknown>>;
}) {
  const safetyRow = makeSafetyScoreCacheRows(nowSec, { held: opts?.heldSafety, buidlMode: opts?.buidlMode });
  const freshAt = nowSec - 60, stablecoinsAt = nowSec - (opts?.stablecoinsAgeSec ?? 60), redemptionAt = nowSec - (opts?.redemptionAgeSec ?? 60), dewsAt = nowSec - (opts?.dewsAgeSec ?? 60);
  const mkAsset = (id: string, name: string, symbol: string, gecko_id: string, price: number, currentDeviationBps: number, peggedUSD: number) => ({
    id, name, symbol, gecko_id, pegType: "peggedUSD", pegMechanism: "fiat-backed", price, priceSource: "coingecko", priceConfidence: "high", priceObservedAt: freshAt,
    currentPeg: { currentDeviationBps, pegReference: { valueUsd: 1, source: "median", contributorCount: 10, asOf: freshAt }, pegReferenceUnavailable: false, currentPriceUnavailable: false, primaryTrust: "confirm_required", dexPriceCheck: null },
    circulating: { peggedUSD }, chains: ["Ethereum"],
  });
  const stablecoinsPayload = {
    peggedAssets: [mkAsset("usdc-circle", "USD Coin", "USDC", "usd-coin", 0.9999, -1, 35e9), mkAsset("usdt-tether", "Tether", "USDT", "tether", 1, 0, 120e9), ...(opts?.malformedStablecoinEntry ? [{ id: "", symbol: "" }] : [])]
      .map((a) => a.id === opts?.nullStablecoinPriceFor ? { ...a, price: null } : a),
  };
  const mkPeg = (id: string, symbol: string, name: string, extra: Record<string, unknown>) => ({
    id, symbol, name, pegType: "peggedUSD", pegCurrency: "USD", governance: "centralized", spreadPenalty: 0, eventCount: 1, activeDepeg: false, trackingSpanDays: 365, methodologyVersion: "6.54", ...extra,
  });
  const pegAnalyticsPayload = {
    computedAtSec: freshAt, depegEventsToday: 0, depegEventsYesterday: 0,
    pegData: [
      mkPeg("usdc-circle", "USDC", "USD Coin", { currentDeviationBps: -1, price: 0.9998, priceSource: "peg-analytics-quote", priceObservedAt: freshAt - 600, pegScore: 98, pegPct: 99.9, severityScore: 99, worstDeviationBps: -120, lastEventAt: freshAt - 86400 * 30 }),
      mkPeg("usdt-tether", "USDT", "Tether", { currentDeviationBps: 0, pegScore: 97, pegPct: 99.8, severityScore: 98, worstDeviationBps: -110, lastEventAt: freshAt - 86400 * 60 }),
    ],
  };
  const mkH = (horizon: "24h" | "7d", probability: number, probabilityDisplay: string, lower: number, upper: number, c: number, nc: number, d: number) => ({
    horizon, state: "benchmarked" as const, probability, probabilityDisplay, probabilityInterval: { lower, upper }, rawAtRisk: 50, uniqueCoins: 20, intervalClosures: c, intervalNonClosures: nc, horizonEndAt: freshAt + d, anchoredLabel: horizon,
  });
  const ddrDur = { suppressed: false, suppressedReason: null, stratum: "below · moderate · USD", medianSec: 14400, iqrSec: [7200, 28800], ageStatus: "ordinary", horizons: [mkH("24h", 0.82, "75-88%", 0.75, 0.88, 41, 9, 86400), mkH("7d", 0.95, "90-98%", 0.9, 0.98, 47, 3, 7 * 86400)] };
  const ddrRows = opts?.activeDdrCoinId ? [{
    stablecoinId: opts.activeDdrCoinId, symbol: "USDC", name: "USD Coin", pegCurrency: "USD", governance: "centralized", status: null, eventId: 777, incidentKey: "inc-777", startedAt: freshAt - 7200, direction: "below", kind: "prediction",
    prediction: { state: "frozen", publicPredictionId: 42, incidentKey: "inc-777", predictionPolicyVersion: "2.0", predictionMethodologyVersion: DDR_METHODOLOGY_VERSION, predictionMethodologyVersionLabel: `v${DDR_METHODOLOGY_VERSION}`, resolutionRubricVersion: "2.0", durationModelVersion: "2.0", incidentGroupingVersion: "2.0", supportRulesVersion: "2.0", eligibleAt: freshAt - 3600, policyDelaySec: 3600, lockedAt: freshAt - 3500, publishedAt: freshAt - 3400, publicationSnapshotToken: "snap-tok-1", snapshotGeneration: 10, eventAgeAtLockSec: 3700, lockTiming: "on_time", source: "public_prediction", deferralReason: null, deferralCount: null, rowHash: "b".repeat(64), lineage: null, modelAsOf: freshAt, latestErratum: null, errataCount: 0, errataHistory: [] },
    frozen: {
      resolution: { tier: "recovery_likely", factors: [] }, duration: { ...ddrDur, remainingAsOf: freshAt - 3500, medianResolveAt: nowSec + 10_000, iqrResolveAt: [freshAt + 3700, freshAt + 25_300] }, relatedContext: {},
      sourceRow: { stablecoinId: opts.activeDdrCoinId, symbol: "USDC", name: "USD Coin", pegCurrency: "USD", governance: "centralized", status: null, eventId: 777, startedAt: freshAt - 7200, ageSec: 3700, direction: "below", peakDeviationBps: -250, currentDeviationBps: -180, resolution: { tier: "recovery_likely", factors: [] }, duration: ddrDur, relatedContext: {} },
    },
    live: { currentEventId: 777, ageSec: 7200, peakDeviationBps: -250, currentDeviationBps: -180, eventState: "active", updatedAt: freshAt, stale: false, degradedReason: null },
  }] : [];
  const ddrPayload = {
    _meta: {
      schemaVersion: 2, dataAsOf: freshAt, modelAsOf: freshAt, computedAt: freshAt, expiresAt: freshAt + 1800, lastRefreshAttemptAt: freshAt, snapshotToken: "snap-tok-1", snapshotGeneration: 10,
      publicPredictionIds: opts?.activeDdrCoinId ? [42] : [], publicPredictionRowHashes: opts?.activeDdrCoinId ? { "42": "b".repeat(64) } : {}, basePayloadHash: "c".repeat(64),
      readOverlay: { status: "none", resolvedExcludedCount: 0, errataAppliedCount: 0, lockDeferredAddedCount: 0 }, degraded: false, degradedReason: null, degradedReasonDetail: null,
      publicWarning: "DDR is a calibrated model readout.", resolutionRubricVersion: "2.0", durationModelVersion: "2.0", durationBand: { label: "typical_range", lowerPercentile: 15, upperPercentile: 85 }, incidentGroupingVersion: "2.0", supportRulesVersion: "2.0", lineage: null,
    },
    rows: ddrRows,
    methodology: { version: DDR_METHODOLOGY_VERSION, versionLabel: `v${DDR_METHODOLOGY_VERSION}`, currentVersion: DDR_METHODOLOGY_VERSION, currentVersionLabel: `v${DDR_METHODOLOGY_VERSION}`, changelogPath: "/methodology/depeg-resolver-changelog/", asOf: freshAt, isCurrent: true },
  };
  ddrPayload._meta.basePayloadHash = computeDdrManifestBasePayloadHash(DdrResponseSchema.parse(ddrPayload));
  const ddrEnvelope = { generation: DDR_SNAPSHOT_CACHE_GENERATION, methodologyVersion: DDR_METHODOLOGY_VERSION, payload: ddrPayload };
  const dewsPointer = { updatedAt: dewsAt, source: "compute-dews", publishStatus: "published", coverageVersion: 2, expectedRowCount: 2, stablecoinIdsDigest: "d".repeat(64) };
  const cacheRows = [
    { key: "stablecoins", value: JSON.stringify(stablecoinsPayload), updated_at: stablecoinsAt },
    ...(opts?.missingPegAnalytics ? [] : [{ key: "peg-analytics", value: JSON.stringify(pegAnalyticsPayload), updated_at: freshAt }]),
    { key: "depeg-resolver:snapshot", value: JSON.stringify(ddrEnvelope), updated_at: freshAt },
    { key: "dews:published-generation", value: JSON.stringify(dewsPointer), updated_at: dewsAt },
  ];
  const redemptionRows = [
    opts?.eventualOnlyRedemptionCoinId === "usdc-circle"
      ? { ...makeValidRedemptionRow("usdc-circle", redemptionAt, { capacitySemantics: "eventual-only", eventualRedeemabilityScore: 72 }), score: null, capacity_score: null, immediate_capacity_usd: null, immediate_capacity_ratio: null }
      : makeValidRedemptionRow("usdc-circle", redemptionAt),
    opts?.malformedRedemptionCoinId === "usdt-tether" ? { ...makeValidRedemptionRow("usdt-tether", redemptionAt), details_json: "{not-json" } : makeValidRedemptionRow("usdt-tether", redemptionAt),
  ];
  const prevRunAt = nowSec - 3 * 3600;
  const prevRedemptionRows = ["usdc-circle", "usdt-tether"].map((id) => ({ ...makeValidRedemptionRow(id, prevRunAt), snapshot_run_id: "run-0" }));
  const mkRun = (run_id: string, at: number) => ({ run_id, completed_at: at, status: "completed", expected_count: 2, written_count: 2, min_updated_at: at, max_updated_at: at, methodology_version: "4.0", metadata_json: null });
  const redemptionRuns = [mkRun("run-1", redemptionAt), ...(opts?.malformedRedemptionCoinId ? [mkRun("run-0", prevRunAt)] : [])];
  const dexSrcJson = JSON.stringify({ aggregateObservedAt: freshAt, sources: [] });
  const dexBase = { volume_availability_json: null, protocol_tvl_json: "{}", chain_tvl_json: "{}", top_pools_json: "[]", score_components_json: null, source_mix_json: "{}", methodology_version: "5.2", total_volume_7d_measured: 1, updated_at: freshAt };
  const mkDex = (id: string, tvl: number, vol: number, pools: number, score: number, conf: number, eff: number, bal: number, org: number, price: number) => ({
    ...dexBase, stablecoin_id: id, total_tvl_usd: tvl, total_volume_24h_usd: vol, total_volume_7d_usd: vol * 7, pool_count: pools, pair_count: pools, chain_count: 5, concentration_hhi: 0.1, depth_stability: 0.9, avg_pool_stress: 0.1,
    weighted_balance_ratio: 0.95, organic_fraction: 0.85, durability_score: 90, locked_liquidity_pct: 50, liquidity_score: score, coverage_class: "primary", coverage_confidence: conf, effective_tvl_usd: eff,
    balance_measured_tvl_usd: bal, organic_measured_tvl_usd: org, publication_generation_id: "dex:coin-row", dex_price_stablecoin_id: id, dex_price_usd: price, dex_price_updated_at: freshAt, dex_price_sources_json: dexSrcJson,
  });
  const dexRows = [
    mkDex("usdc-circle", 4.5e9, 1.2e9, 140, 96, 0.95, 4.1e9, 4e9, 3.8e9, 0.9999),
    mkDex("usdt-tether", 5.2e9, 2.1e9, 180, 97, 0.96, 4.9e9, 4.7e9, 4.5e9, 1),
    { ...dexBase, stablecoin_id: "__global__", total_tvl_usd: 0, total_volume_24h_usd: 0, total_volume_7d_usd: 0, pool_count: 0, pair_count: 0, chain_count: 0, concentration_hhi: null, depth_stability: null, avg_pool_stress: null, weighted_balance_ratio: null, organic_fraction: null, durability_score: null, locked_liquidity_pct: null, liquidity_score: null, coverage_class: null, coverage_confidence: null, effective_tvl_usd: null, balance_measured_tvl_usd: null, organic_measured_tvl_usd: null, publication_generation_id: "dex:gen-1", dex_price_stablecoin_id: null, dex_price_usd: null, dex_price_updated_at: null, dex_price_sources_json: null },
  ].map((row) => ({ ...row, ...opts?.dexRowOverrides?.[row.stablecoin_id] }));

  const executedSqls: string[] = [];
  const db = mockD1([
    queryRows("SELECT key, value, updated_at FROM cache WHERE key IN", cacheRows),
    { match: "FROM cache WHERE key = ?", matchBinds: ["stablecoins"], first: cacheRows[0], rows: [cacheRows[0]] },
    { match: "i.value AS score_index", first: safetyRow, rows: [safetyRow] },
    queryRows("FROM depeg_events_with_provenance", opts?.activeDepegRows ?? []),
    { match: "FROM cron_runs WHERE job = ?1", first: { started_at: freshAt }, rows: [{ started_at: freshAt }] },
    { match: "job = 'sync-dex-liquidity'", first: { status: "ok", metadata: null }, rows: [{ status: "ok", metadata: null }] },
    queryRows("pharos:depeg-event-projection:active-incidents"),
    { match: "LEFT JOIN dex_liquidity", rows: [{ ...dexRows[0], projection_total_count: 2 }] },
    queryRows("CROSS JOIN dex_liquidity_history", []), queryRows("FROM dex_prices WHERE", []), queryRows("FROM dex_deployment_outcomes", []),
    queryRows("FROM dex_liquidity WHERE", dexRows), queryRows("FROM dex_liquidity d", dexRows), queryRows("FROM redemption_backstop_runs", redemptionRuns),
    queryRows("FROM stress_signal_publication_rows", [{ stablecoin_id: "usdc-circle", score: 8, band: "CALM", computed_at: dewsAt }, { stablecoin_id: "usdt-tether", score: 11, band: "CALM", computed_at: dewsAt }]),
    { match: "FROM redemption_backstop_run_rows", matchBinds: ["run-0", "", 50], rows: prevRedemptionRows },
    queryRows("FROM redemption_backstop_run_rows", redemptionRows), queryRows("FROM depeg_resolver_prediction_lock_state ls"),
    { match: "FROM depeg_resolver_publication_snapshots", first: null, rows: [] }, { match: "FROM depeg_resolver_publication_snapshot_refs", first: null, rows: [] },
    queryRows("\n         FROM depeg_resolver_prediction_errata", opts?.ddrErratum
      ? [{ id: 1, public_prediction_id: 42, incident_key: "inc-777", event_id: 777, assessment_id: 10, reason: "upstream_data_error", operator_note: "test erratum", replacement_assessment_id: null, replacement_row_hash: null, row_hash_before: "b".repeat(64), created_at: freshAt, created_by: "test" }] : []),
  ]);
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => (executedSqls.push(sql), origPrepare(sql))) as typeof db.prepare;
  return { db, executedSqls, safetyRow };
}

describe("deployment-resolver", () => {
  it("resolves chain aliases, display names, numeric EVM IDs, and CAIP-2", () => {
    for (const [input, expected] of [
      ["eth", "ethereum"], ["1", "ethereum"], ["eip155:8453", "base"], ["OP Mainnet", "optimism"],
      ["Kaia", "klaytn"], ["sol", "solana"], ["trx", "tron"], ["not-a-real-chain", null], ["01", null],
      ["constructor", null], ["__proto__", null],
    ] as const) expect(resolveDeploymentChainId(input)).toBe(expected);
  });

  it("normalizes addresses per chain family while keeping case-sensitive chains exact", () => {
    const usdq = "5553445100000000000000000000000000000000.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs";
    for (const [chain, addr, expected] of [
      ["ethereum", USDC_ETH_CHECKSUM, USDC_ETH], ["kava", "usdx", "usdx"],
      ["starknet", "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb"],
      ["sui", "0x2::usdc::USDC", `0x${"0".repeat(63)}2::usdc::USDC`],
      ["hedera", "0x00000000000000000000000000000000009Ce723", "0.0.10282787"],
      ["xrpl", "USDQ.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs", usdq],
      ["xrpl", "USDQ-rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs", usdq],
      ["xrpl", "00000000000000000000000054424C0000000000.rJNE2NNz83GJYtWVLwMvchDWEon3huWnFn", "TBL.rJNE2NNz83GJYtWVLwMvchDWEon3huWnFn"],
      ["stellar", "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", "USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"],
      ["hedera", "0.0.456858", "0.0.456858"],
      ["injective", "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7", `peggy${USDT_ETH}`],
      ["xrpl", "524c555344000000000000000000000000000000.rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De", "524C555344000000000000000000000000000000.rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De"],
      ["solana", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
    ] as const) expect(normalizeDeploymentAddress(chain, addr)).toBe(expected);
    expect(normalizeAddressForChainlessLookup("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).toEqual(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]);
    expect(parseContractTuple("eip155:1:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")).toEqual({ rawChain: "eip155:1", rawAddress: USDC_ETH_CHECKSUM });
    expect(parseContractTuple("sui:0xdba3::usdc::USDC")).toEqual({ rawChain: "sui", rawAddress: "0xdba3::usdc::USDC" });
  });

  it("resolves every deployment in WORKER_TRACKED_STABLECOINS without misses", () => {
    let checked = 0;
    for (const coin of WORKER_TRACKED_STABLECOINS) {
      for (const deployment of [...(coin.contracts ?? []), ...(coin.tradedContracts ?? [])]) {
        const result = resolveContractDeployment(deployment.chain, deployment.address);
        expect(result.ok, `${coin.id} ${deployment.chain}:${deployment.address}`).toBe(true);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(2000);
  });
});

const NOW_SEC = 1_797_600_000;
function freezeNow(nowSec = NOW_SEC) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowSec * 1000);
  return nowSec;
}
const riskUrl = (query = "") => new URL(`${API}/risk-check${query && "?"}${query}`);
const hasSql = (sqls: string[], fragment: string) => sqls.some((sql) => sql.includes(fragment));
const ERRATA_SQL = "\n         FROM depeg_resolver_prediction_errata";

describe("Wave 2 endpoints: compliance, resolve, risk-check", () => {
  afterEach(() => vi.useRealTimers());

  it("serves GET /api/compliance and GET /api/compliance/:id with split MiCA/GENIUS clocks and R1/R4 provenance", async () => {
    expect(getEndpointRequiredKeyPlans("/api/compliance")).toEqual(["commercial", "institutional"]);
    expect(getEndpointRequiredKeyPlans("/api/compliance/usdc-circle")).toEqual(["commercial", "institutional"]);
    const nowSec = freezeNow(Date.parse("2026-12-25T12:00:00Z") / 1000);
    const compQ = (q = "") => handleCompliance(new URL(`${API}/compliance${q && "?"}${q}`));
    const listRes = await compQ();
    expect([listRes.status, ...hdr(listRes, "Cache-Control", "X-Data-Freshness", "X-Data-Freshness-Reason")]).toEqual([200, "no-store", "degraded", "partial-review-dates"]);
    const listBody = ComplianceListResponseSchema.parse(await listRes.json());
    expect(listBody.regimes.genius).toMatchObject({ isEffective: false, effectiveDate: "2027-01-18" });
    expect(listBody.regimes.mica).toMatchObject({ cliffRemediationDate: "2027-01-08", oldestReviewedAt: expect.any(String), latestReviewedAt: expect.any(String) });
    expect(listBody.regimes.mica.datedRows + listBody.regimes.mica.undatedRows).toBe(listBody.summary.micaAssessed);
    expect(listBody._meta).toMatchObject({ status: "degraded", dependencies: { mica: { status: "degraded", reason: "partial-review-dates" }, genius: { status: "fresh", reason: null } } });
    expect(listBody.summary.totalCoins).toBe(listBody.coins.length);
    expect(listBody.summary.unassessedCoins).toBeGreaterThan(0);
    expect(listBody.coins.find((c) => c.mica === null && c.genius === null)).toMatchObject({ micaUnavailableReason: "not-reviewed", geniusUnavailableReason: "not-reviewed" });

    const geniusRes = await compQ("regime=genius");
    expect(geniusRes.headers.get("Cache-Control")).toContain("s-maxage=");
    expect(geniusRes.headers.get("X-Data-Updated-At")).toBe(String(resolveGeniusUpdatedAtSec(ComplianceListResponseSchema.parse(await geniusRes.json()).coins, nowSec)));
    const micaRes = await compQ("regime=mica");
    expect(hdr(micaRes, "Cache-Control", "X-Data-Freshness", "X-Data-Freshness-Reason")).toEqual(["no-store", "degraded", "partial-review-dates"]);

    const alusdRes = await handleComplianceCoin("alusd-alchemix");
    expect([alusdRes.status, ...hdr(alusdRes, "Cache-Control", "X-Data-Freshness")]).toEqual([200, "public, s-maxage=3600, max-age=300", "fresh"]);
    const alusdBody = ComplianceCoinResponseSchema.parse(await alusdRes.json());
    expect(alusdBody.coin.genius).toMatchObject({ reserveDisclosurePresent: null, redemptionPolicyPresent: true });
    expect(alusdBody._meta).toMatchObject({ status: "fresh", dependencies: { mica: { status: "fresh" }, genius: { status: "fresh" } } });

    const bdRes = await handleComplianceCoin("bd-basedollar");
    expect([bdRes.status, ...hdr(bdRes, "Cache-Control", "X-Data-Updated-At", "X-Data-Age", "X-Data-Freshness-Reason")]).toEqual([200, "no-store", "unknown", "unavailable", "missing-review-date"]);
    expect(ComplianceCoinResponseSchema.parse(await bdRes.json())._meta).toMatchObject({ status: "unknown", updatedAt: null, reason: "missing-review-date", dependencies: { mica: { status: "unavailable", reason: "missing-review-date" }, genius: { status: "fresh" } } });

    const eurwRes = await handleComplianceCoin("eurw-newrails");
    expect(eurwRes.headers.get("Cache-Control")).toContain("s-maxage=");
    expect(eurwRes.headers.get("X-Data-Updated-At")).toBe(String(Date.parse("2026-10-15T00:00:00Z") / 1000));
    const eurwBody = ComplianceCoinResponseSchema.parse(await eurwRes.json());
    expect(eurwBody.coin.mica?.reviewedAt).toBe("2026-12-18");
    expect(eurwBody.regimes.mica).toEqual({ cliffRemediationDate: "2027-01-08", latestReviewedAt: "2026-12-18", oldestReviewedAt: "2026-12-18", datedRows: 1, undatedRows: 0 });

    const empty = await compQ("geniusStatus=unreviewed&regime=genius");
    expect(hdr(empty, "Cache-Control", "X-Data-Age")).toEqual(["no-store", "unavailable"]);
    expect(ComplianceListResponseSchema.parse(await empty.json())._meta).toMatchObject({ updatedAt: null, status: "unknown", reason: "missing-review-date" });
    expect((await compQ("regime=bogus")).status).toBe(400);
    expect((await handleComplianceCoin("does-not-exist")).status).toBe(404);
  });

  it("evaluates split compliance clocks across dated, partial, undated, regime, future-dated, and risk-check cases", () => {
    const nowSec = Date.parse("2026-12-25T12:00:00Z") / 1000;
    const d = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000;
    const cases = [
      [[{ mica: { reviewedAt: "2026-11-01" }, genius: { reviewedAt: "2026-12-10" } }, { mica: { reviewedAt: "2026-12-15" }, genius: { reviewedAt: "2026-11-20" } }], "all", "fresh", d("2026-11-01"), null, "s-maxage", "fresh", "fresh"],
      [[{ mica: { reviewedAt: "2026-12-18" } }, { mica: {} }], "mica", "degraded", d("2026-12-18"), "partial-review-dates", "no-store", "degraded", "unavailable"],
      [[{ mica: {} }, { mica: {} }], "mica", "unknown", null, "missing-review-date", "no-store", "unavailable", "unavailable"],
      [[{ mica: {}, genius: { reviewedAt: "2026-12-20" } }], "mica", "unknown", null, "missing-review-date", "no-store", "unavailable", "fresh"],
      [[{ mica: {}, genius: { reviewedAt: "2026-12-20" } }], "genius", "fresh", d("2026-12-20"), null, "s-maxage", "unavailable", "fresh"],
      [[{ mica: {}, genius: { reviewedAt: "2026-12-20" } }], "all", "unknown", null, "missing-review-date", "no-store", "unavailable", "fresh"],
      [[{ mica: { reviewedAt: "2026-12-10" } }, { mica: { reviewedAt: "2028-01-01" } }], "mica", "degraded", d("2026-12-10"), "partial-review-dates", "no-store", "degraded", "unavailable"],
      [[{ mica: { reviewedAt: "2028-01-01" }, genius: { reviewedAt: "2028-01-01" } }], "all", "unknown", null, "missing-review-date", "no-store", "unavailable", "unavailable"],
    ] as const;
    for (const [rows, scope, status, updatedAt, reason, cc, mDep, gDep] of cases) {
      const { meta, headers } = buildComplianceFreshness(rows, nowSec, scope);
      expect([meta.status, meta.updatedAt, meta.dependencies?.mica?.status, meta.dependencies?.genius?.status, headers["X-Data-Freshness"]])
        .toEqual([status, updatedAt, mDep, gDep, status]);
      if (cc === "no-store") expect(headers["Cache-Control"]).toBe("no-store");
      else expect(headers["Cache-Control"]).toContain("s-maxage=");
      if (status === "unknown") expect(headers["X-Data-Age"]).toBe("unavailable");
      if (reason != null) expect(headers["X-Data-Freshness-Reason"]).toBe(reason);
    }
    const mixed = [{ mica: { reviewedAt: "2026-11-01" }, genius: { reviewedAt: "2028-01-01" } }];
    expect([resolveMicaUpdatedAtSec(mixed, nowSec), resolveGeniusUpdatedAtSec(mixed, nowSec)]).toEqual([d("2026-11-01"), null]);
    expect(evaluateComplianceDependency(mixed, nowSec)).toMatchObject({ status: "unavailable", updatedAt: null, reason: "missing-review-date" });
    expect(evaluateComplianceDependency([{ mica: { reviewedAt: "2026-12-18" }, genius: { reviewedAt: "2026-10-15" } }, { mica: {}, genius: { reviewedAt: "2026-12-18" } }], nowSec))
      .toMatchObject({ status: "degraded", updatedAt: d("2026-10-15"), reason: "partial-review-dates" });
  });

  it("serves GET /api/resolve across all 4 query modes, cross-chain collisions, and batch partial misses", async () => {
    expect(getEndpointRequiredKeyPlans("/api/resolve")).toBeNull();
    const resolveQ = (q: string) => handleResolve(new URL(`https://api.pharos.watch/api/resolve?${q}`));

    const single = await resolveQ(`chain=eip155:1&address=${USDC_ETH_CHECKSUM}`);
    expect(single.status).toBe(200);
    expect(ResolveResponseSchema.parse(await single.json())).toMatchObject({ mode: "deployment", coin: { id: "usdc-circle" }, query: { chain: "ethereum" } });

    const byAddr = new Map<string, Set<string>>();
    let collidingAddress: string | null = null;
    for (const coin of WORKER_TRACKED_STABLECOINS) {
      for (const c of coin.contracts ?? []) {
        const norm = normalizeDeploymentAddress(resolveDeploymentChainId(c.chain) ?? c.chain, c.address);
        const set = byAddr.get(norm) ?? new Set<string>();
        set.add(coin.id); byAddr.set(norm, set);
        if (set.size > 1 && !collidingAddress) collidingAddress = c.address;
      }
    }
    expect(collidingAddress).not.toBeNull();
    const addr = await resolveQ(`address=${encodeURIComponent(collidingAddress!)}`);
    const addrBody = ResolveResponseSchema.parse(await addr.json());
    expect([addr.status, addrBody.mode === "address" && addrBody.ambiguousCoin && addrBody.matchCount > 1]).toEqual([200, true]);

    const coin = await resolveQ("geckoId=usd-coin");
    const coinBody = ResolveResponseSchema.parse(await coin.json());
    expect([coin.status, coinBody.mode === "coin" && coinBody.coin.id === "usdc-circle" && coinBody.deployments.length > 5]).toEqual([200, true]);

    const batch = await resolveQ(`contracts=ethereum:${USDC_ETH_CHECKSUM},bogus:0x1,not-a-tuple,ethereum:0x${"0".repeat(40)}`);
    const batchBody = ResolveResponseSchema.parse(await batch.json());
    expect(batch.status).toBe(200);
    expect(batchBody).toMatchObject({ mode: "batch", matchedCount: 1, unresolvedCount: 3 });
    if (batchBody.mode === "batch") expect(batchBody.results.map((r) => r.reason)).toEqual([null, "unknown-chain", "invalid-contract", "deployment-not-found"]);

    const unknownChain = await resolveQ("chain=mars&address=0x1");
    expect(unknownChain.status).toBe(400); expect(await unknownChain.json()).toMatchObject({ reason: "unknown-chain" });
    expect([(await resolveQ("id=usdc-circle&address=0x1")).status, (await resolveQ(`contracts=${Array.from({ length: 51 }, () => `ethereum:${USDC_ETH}`).join(",")}`)).status]).toEqual([400, 400]);
  });

  it("serves GET /api/risk-check healthy path with bounded cache headers, pillars, and zero calm-market DDR reads", async () => {
    expect(getEndpointRequiredKeyPlans("/api/risk-check")).toEqual(["commercial", "institutional"]);
    const nowSec = freezeNow();
    const { db, executedSqls } = buildRiskCheckMockDb(nowSec);
    const res = await handleRiskCheck(db, riskUrl(`ids=usdc-circle,unknown-coin&contracts=ethereum:${USDT_ETH}`));
    expect(executedSqls.find((sql) => sql.includes("active-incidents"))).toContain("incidents.stablecoin_id IN (?,?)");
    expect([res.status, res.headers.get("X-Safety-Score-Status"), res.headers.get("X-Safety-Score-Generation")]).toEqual([200, "current", "v9:test-gen-1"]);
    expect(res.headers.get("Cache-Control")).toContain("s-maxage=");
    expect(res.headers.get("Cache-Control")).not.toBe("no-store");

    const body = RiskCheckResponseSchema.parse(await res.json());
    expect(body).toMatchObject({ requestedCount: 3, resolvedCount: 2, unresolved: [{ input: "unknown-coin", kind: "id", reason: "unknown-stablecoin" }] });
    expect(body.assets["usdc-circle"].safety).toMatchObject({ ratingStatus: "rated", score: 88, grade: "A-", pillars: { backing: 91, exit: 94, control: 78 }, publicationStatus: "current", unavailableReason: null });
    expect(body.assets["usdt-tether"].safety).toMatchObject({ ratingStatus: "pipeline-gap", score: null, grade: null, pillars: null, unavailableReason: "pipeline-gap" });
    expect(body.assets["usdc-circle"].ddr).toMatchObject({ outlook: null, unavailableReason: "no-ddr-row" });
    expect(body.assets["usdc-circle"].controls.liveFreezeTrackerCovered).toBe(true);
    expect(body.assets["usdc-circle"].peg).toMatchObject({ price: 0.9999, priceSource: "coingecko", priceObservedAt: nowSec - 60, pegScore: 98, unavailableReason: null });
    expect(body.assets["usdc-circle"].liquidity).toMatchObject({ volume24hUsd: 1_200_000_000, dexPriceUsd: 0.9999, unavailableReason: null });
    expect(body._meta.dependencies?.dexLiquidity?.generationId).toBe("dex:gen-1");
    expect(body._meta.dependencies?.activeDepegs).toMatchObject({ status: "fresh", updatedAt: nowSec - 60 });
    expect(body._meta.dependencies?.compliance).toMatchObject({ status: "unavailable", updatedAt: null, reason: "missing-review-date" });
    expect(body._meta.status).toBe("fresh");

    // Canonicalized like the edge-cache key: reordering and duplication give one body.
    const reordered = await handleRiskCheck(db, riskUrl(`contracts=ethereum:${USDT_ETH},ethereum:${USDT_ETH}&ids=zz-unknown,unknown-coin,usdc-circle,unknown-coin`));
    const reorderedBody = RiskCheckResponseSchema.parse(await reordered.json());
    expect(reorderedBody.requestedCount).toBe(4);
    expect(reorderedBody.unresolved.map((entry) => entry.input)).toEqual(["unknown-coin", "zz-unknown"]);
    const canonical = await handleRiskCheck(db, riskUrl(`ids=unknown-coin,usdc-circle,zz-unknown&contracts=ethereum:${USDT_ETH}`));
    expect(JSON.stringify(RiskCheckResponseSchema.parse(await canonical.json()))).toBe(JSON.stringify(reorderedBody));
    const duplicatesOnly = await handleRiskCheck(db, riskUrl(`ids=${Array.from({ length: 30 }, () => "usdc-circle").join(",")}`));
    expect(duplicatesOnly.status).toBe(200);
    expect(RiskCheckResponseSchema.parse(await duplicatesOnly.json()).requestedCount).toBe(1);

    // Zero DDR manifest/errata D1 reads when no requested coin has an active DDR row
    for (const fragment of ["depeg_resolver_publication_snapshots", ERRATA_SQL, SAFETY_SCORE_V9_CACHE_KEYS.publication]) {
      expect(hasSql(executedSqls, fragment)).toBe(false);
    }
  });

  it.each(["post-cutover", "pre-cutover-rated"] as const)(
    "reports tokenized-fund-not-graded on /api/risk-check and MCP get_risk_check (%s snapshot)",
    async (buidlMode) => {
      const nowSec = freezeNow();
      const { db } = buildRiskCheckMockDb(nowSec, { buidlMode });
      const res = await handleRiskCheck(db, riskUrl("ids=buidl-blackrock,dai-makerdao"));
      expect(res.status).toBe(200);
      const body = RiskCheckResponseSchema.parse(await res.json());
      const notRated = { ratingStatus: "not-rated", score: null, grade: "NR", pillars: null };
      expect(body.assets["buidl-blackrock"].safety).toMatchObject({ ...notRated, publicationStatus: "current", unavailableReason: "tokenized-fund-not-graded" });
      expect(body.assets["dai-makerdao"].safety).toMatchObject({ ...notRated, unavailableReason: "not-rated" });
      const mcpRes = await handleMcp(db, new Request(`${API}/mcp`, {
        method: "POST", headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
        body: JSON.stringify(toolCall(99, "get_risk_check", { ids: ["buidl-blackrock"] })),
      }), undefined, makeMcpKey());
      expect(mcpRes.status).toBe(200);
      const mcpBody = (await mcpRes.json()) as { result: { isError: boolean; structuredContent: { assets: Record<string, { safety: Record<string, unknown> }> } } };
      expect(mcpBody.result.isError).toBe(false);
      expect(mcpBody.result.structuredContent.assets["buidl-blackrock"].safety)
        .toMatchObject({ grade: "NR", score: null, pillars: null, unavailableReason: "tokenized-fund-not-graded" });
    },
  );

  it("enforces R1-R8 on /api/risk-check: held safety, missing peg-analytics cache, redemption run fallback, and DDR errata", async () => {
    const nowSec = freezeNow();
    // Held safety + missing peg-analytics cache + malformed redemption on usdt-tether
    const { db } = buildRiskCheckMockDb(nowSec, { heldSafety: true, missingPegAnalytics: true, malformedRedemptionCoinId: "usdt-tether" });
    const r = await handleRiskCheck(db, riskUrl("ids=usdc-circle,usdt-tether"));
    expect([r.status, r.headers.get("Cache-Control"), r.headers.get("X-Safety-Score-Status")]).toEqual([200, "no-store", "held"]);
    const body = RiskCheckResponseSchema.parse(await r.json());
    expect(body.assets["usdc-circle"]).toMatchObject({
      safety: { publicationStatus: "held", unavailableReason: "v9-publication-held", ...QUALIFIERS },
      peg: { pegScore: null, unavailableReason: "peg-analytics-missing-cache" },
      redemption: { score: 92 },
    });
    expect(body.assets["usdt-tether"].redemption.score).toBe(92);
    expect(body._meta.dependencies).toMatchObject({
      redemptionBackstops: { status: "fresh", generationId: "run-0", updatedAt: nowSec - 3 * 3600 },
      pegAnalytics: { status: "unavailable", reason: "missing-cache" },
    });

    const ddrCase = buildRiskCheckMockDb(nowSec, { activeDdrCoinId: "usdc-circle", ddrErratum: true });
    const ddrBody = RiskCheckResponseSchema.parse(await (await handleRiskCheck(ddrCase.db, riskUrl("ids=usdc-circle"))).json());
    expect([hasSql(ddrCase.executedSqls, "depeg_resolver_publication_snapshots"), hasSql(ddrCase.executedSqls, ERRATA_SQL)]).toEqual([true, true]);
    expect(ddrBody.assets["usdc-circle"].ddr).toMatchObject({ outlook: null, unavailableReason: "prediction-invalidated" });
    expect([
      (await handleRiskCheck(db, riskUrl("ids=totally-fake-coin"))).status,
      (await handleRiskCheck(db, riskUrl())).status,
      (await handleRiskCheck(db, riskUrl(`ids=${Array.from({ length: 26 }, (_, i) => `c${i}`).join(",")}`))).status,
    ]).toEqual([404, 400, 400]);
  });

  it("grades each /api/risk-check dependency against its own budget and clamps the cache to the earliest runway", async () => {
    const nowSec = freezeNow();
    // Redemption 3 h old is inside its own budget; stablecoins is 5 min old.
    const { db } = buildRiskCheckMockDb(nowSec, { redemptionAgeSec: 3 * 3600, stablecoinsAgeSec: 300 });
    const res = await handleRiskCheck(db, riskUrl("ids=usdc-circle"));
    const body = RiskCheckResponseSchema.parse(await res.json());
    const dependencies = body._meta.dependencies ?? {};
    expect(dependencies.redemptionBackstops).toMatchObject({ status: "fresh", ageSeconds: 3 * 3600 });
    expect(dependencies.stablecoins).toMatchObject({ status: "fresh", ageSeconds: 300 });
    expect(body._meta.status).toBe("fresh");

    const runways = Object.entries(dependencies)
      .filter(([name, dep]) => name !== "compliance" && dep.updatedAt != null && dep.freshBudgetSec != null)
      .map(([, dep]) => ({ updatedAt: dep.updatedAt as number, budget: dep.freshBudgetSec as number }))
      .sort((left, right) => (left.updatedAt + left.budget) - (right.updatedAt + right.budget));
    const binding = runways[0];
    expect(body._meta).toMatchObject({ updatedAt: binding.updatedAt, freshBudgetSec: binding.budget });
    expect(binding.updatedAt).not.toBe(nowSec - 3 * 3600);
    expect(res.headers.get("X-Data-Updated-At")).toBe(String(binding.updatedAt));
    const expectSMaxAgeWithin = (response: Response, max: number) => {
      const cacheControl = response.headers.get("Cache-Control") ?? "";
      expect(cacheControl).toContain("s-maxage=");
      const sMaxAge = Number(/s-maxage=(\d+)/.exec(cacheControl)?.[1]);
      expect(sMaxAge).toBeGreaterThan(0);
      expect(sMaxAge).toBeLessThanOrEqual(max);
    };
    expectSMaxAgeWithin(res, binding.updatedAt + binding.budget - nowSec);

    // Near the end of the binding runway the TTL is clamped to what remains.
    vi.setSystemTime((binding.updatedAt + binding.budget - 30) * 1000);
    expectSMaxAgeWithin(await handleRiskCheck(db, riskUrl("ids=usdc-circle")), 30);

    // An admitted clocked Curve NAV DEX price bounds Cache-Control / cacheValidUntil by the NAV quote expiry.
    const navPubAt = nowSec - 60;
    const navMarkAt = nowSec - DEX_FRESHNESS_SEC + 15;
    const navPayload = makeClockedCurveNavPayload({
      poolRatioObservedAt: navPubAt - 120, quoteMarkObservedAt: navMarkAt, captureEvaluatedAtSec: navPubAt - 60, quotePublishedAtSec: navPubAt,
    });
    const navCase = buildRiskCheckMockDb(nowSec, { dexRowOverrides: {
      "usdc-circle": { dex_price_usd: 1.07, dex_price_updated_at: navPubAt, dex_price_sources_json: JSON.stringify(navPayload) },
    } });
    vi.setSystemTime(nowSec * 1000);
    const navRes = await handleRiskCheck(navCase.db, riskUrl("ids=usdc-circle"));
    expect(navRes.status).toBe(200);
    expectSMaxAgeWithin(navRes, 15);
    const navBody = RiskCheckResponseSchema.parse(await navRes.json());
    expect(navBody.assets["usdc-circle"].liquidity.dexPriceUsd).toBe(1.07);

    // Once the NAV quote crosses the <4,500 s boundary, /api/risk-check withholds the DEX price.
    vi.setSystemTime((navMarkAt + DEX_FRESHNESS_SEC) * 1000);
    const expiredNavRes = await handleRiskCheck(navCase.db, riskUrl("ids=usdc-circle"));
    expect(RiskCheckResponseSchema.parse(await expiredNavRes.json()).assets["usdc-circle"].liquidity.dexPriceUsd).toBeNull();
  });

  it("discloses eventual-only redemption semantics and keeps /api/risk-check fresh past 30m DEWS cadence", async () => {
    const { db } = buildRiskCheckMockDb(freezeNow(), { eventualOnlyRedemptionCoinId: "usdc-circle", dewsAgeSec: 1900 });
    const res = await handleRiskCheck(db, riskUrl("ids=usdc-circle"));
    expect(res.status).toBe(200); expect(res.headers.get("Cache-Control")).toContain("s-maxage=");
    const body = RiskCheckResponseSchema.parse(await res.json());
    expect(body._meta).toMatchObject({ status: "fresh", dependencies: { dews: { status: "fresh", ageSeconds: 1900, freshBudgetSec: 3600 } } });
    expect(body.assets["usdc-circle"].redemption).toMatchObject({ score: null, capacitySemantics: "eventual-only", eventualRedeemabilityScore: 72, unavailableReason: "eventual-only" });
  });

  it.each([
    ["nominal", { priceSource: "protocol-par" }, {}, "price-nominal-reference"],
    ["refused", { priceSource: "coingecko" }, { currentPriceUnavailable: true }, "price-unavailable"],
  ])("withholds every price field of a %s quote", (_kind, quote, state, unavailableReason) => {
    const scAsset = { ...quote, price: 1, priceConfidence: "high", priceObservedAt: 1, currentPeg: { currentDeviationBps: 0, ...state } } as never;
    expect(buildPegBlock({ scAsset, pegCoin: undefined, stablecoinsUnavailableReason: null, pegAnalyticsUnavailableReason: null, activeDepeg: null, activeDepegsUnavailableReason: null, activeDepegRowUnreadable: false }))
      .toMatchObject({ price: null, priceSource: null, priceConfidence: null, priceObservedAt: null, currentDeviationBps: null, unavailableReason });
  });

  it("quarantines per asset on /api/risk-check: degraded stablecoins, one price producer, unreadable depeg rows, DEX admission", async () => {
    const nowSec = freezeNow();
    const freshAt = nowSec - 60;
    const depegRow = {
      id: 801, stablecoin_id: "usdc-circle", symbol: "USDC", peg_type: "peggedUSD", direction: "below", peak_deviation_bps: -250,
      started_at: freshAt - 7200, ended_at: null, start_price: 0.985, peak_price: 0.975, recovery_price: null, peg_reference: 1,
      source: "live", confirmation_sources: null, pending_reason: null,
    };
    const { db, executedSqls } = buildRiskCheckMockDb(nowSec, {
      malformedStablecoinEntry: true,
      nullStablecoinPriceFor: "usdc-circle",
      activeDepegRows: [depegRow, { ...depegRow, id: 802, stablecoin_id: "usdt-tether", symbol: "USDT", direction: "sideways" }],
      dexRowOverrides: { "usdt-tether": { volume_availability_json: "{}", dex_price_updated_at: freshAt - 120 } },
    });
    const res = await handleRiskCheck(db, riskUrl("ids=usdc-circle,usdt-tether"));
    expect([res.status, res.headers.get("Cache-Control")]).toEqual([200, "no-store"]);
    const body = RiskCheckResponseSchema.parse(await res.json());
    expect(body._meta.dependencies?.stablecoins).toMatchObject({ status: "degraded", reason: "filtered-malformed-entries" });
    expect(body.assets["usdc-circle"]).toMatchObject({
      peg: { price: null, priceSource: null, priceObservedAt: null, unavailableReason: "price-unavailable", activeDepeg: { eventId: 801, direction: "below" } },
      ddr: { unavailableReason: "no-ddr-row" },
      liquidity: { dexPriceUsd: 0.9999 },
    });
    expect(hasSql(executedSqls, "FROM depeg_resolver_prediction_lock_state ls")).toBe(true);
    expect(body.assets["usdt-tether"]).toMatchObject({
      peg: { price: 1, activeDepeg: null, unavailableReason: "active-depeg-row-unreadable" },
      liquidity: { totalTvlUsd: 5_200_000_000, volume24hUsd: null, dexPriceUsd: null, unavailableReason: "volume-24h-availability-record-unreadable" },
    });
  });

  it("unit-tests risk-check runway binding and block assembly", () => {
    const dep = (updatedAt: number) =>
      ({ meta: { updatedAt, ageSeconds: 0, freshBudgetSec: 600, generationId: null, status: "fresh" as const, reason: null }, degradedBudgetSec: null });
    expect(summarizeRiskCheckFreshness({ a: dep(500), b: dep(100), compliance: dep(0) }, "held"))
      .toMatchObject({ binding: { validUntilSec: 700 }, allD1Fresh: false, overallStatus: "degraded" });
    expect(buildDdrBlock(undefined, null, new Set()).unavailableReason).toBe("no-ddr-row");
    expect(buildLiquidityBlock("x", false, undefined, 0).validUntilSec).toBe(Infinity);
  });

  it("canonicalizes sorted comma-separated cache keys for /api/risk-check and /api/resolve", () => {
    const cacheKey = (url: URL) => createEdgeCacheContext(new Request(url), url).cacheKey.url;
    const rcB = cacheKey(riskUrl("ids=usdc-circle,usdt-tether"));
    expect(cacheKey(riskUrl("ids=usdt-tether,usdc-circle&utm=foo"))).toBe(rcB);
    expect(cacheKey(riskUrl("ids=usdc-circle,usdt-tether,usdc-circle"))).toBe(rcB);
    // /api/resolve answers in input order, so a reordering keeps its own key.
    expect(cacheKey(new URL("https://api.pharos.watch/api/resolve?contracts=b:0x2,a:0x1")))
      .not.toBe(cacheKey(new URL("https://api.pharos.watch/api/resolve?contracts=a:0x1,b:0x2&ignored=1")));
  });
});

type McpContent = { grades: Array<{ id: string; grade: string | null; score: number | null }>; assets: Record<string, unknown> };

describe("Wave 3 endpoints: MCP server & SVG safety badge", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("enforces MCP optional-auth/per-tool gating, 405 on GET, protocol version, no-batch, 413 cap, and JSON-RPC lifecycle", async () => {
    const mcpUrl = `${API}/mcp`;
    expect([getPublicApiAccess("/api/mcp"), getEndpointRequiredKeyPlans("/api/mcp"), resolveRoute(new URL(mcpUrl), "GET")?.methodValidation?.allowedMethods]).toEqual(["optional", null, ["POST"]]);
    const unauthReq = new Request(mcpUrl, { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.10" } });
    expect((await evaluateAccessGate(unauthReq, new URL(mcpUrl), { API_KEY_HASH_PEPPER: "p" } as never)).response?.status).toBe(503);
    const anonLimit = vi.fn().mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
    const anonEnv = { API_KEY_HASH_PEPPER: "p", SAFETY_GRADES_RATE_LIMIT: { limit: anonLimit } } as never;
    const anonAllowed = await evaluateAccessGate(unauthReq, new URL(mcpUrl), anonEnv);
    expect([anonAllowed.response, anonAllowed.apiKey]).toEqual([null, null]);
    expect(anonLimit).toHaveBeenCalledWith({ key: "192.0.2.10" });
    expect((await evaluateAccessGate(unauthReq, new URL(mcpUrl), anonEnv)).response?.status).toBe(429);
    const badKeyReq = new Request(mcpUrl, { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.10", "X-API-Key": "ph_live_invalid" } });
    expect((await evaluateAccessGate(badKeyReq, new URL(mcpUrl), anonEnv)).response?.status).toBe(401);

    const { db } = buildRiskCheckMockDb(freezeNow());
    const commercial = makeMcpKey({ plan: "commercial" }), institutional = makeMcpKey({ plan: "institutional" });
    const freePartner = makeMcpKey({ plan: "free_partner", rateLimitPerMinute: 60 }), donor = makeMcpKey({ tier: "donor", plan: null, rateLimitPerMinute: 10 });
    const anonTools = ["get_safety_grades", "get_dependency_graph", "get_dependency_scenarios"];
    const coreTools = [
      "resolve_stablecoin", "get_safety_report_card", "get_depeg_events", "get_stress_signals", "get_stablecoin_reserves", "list_stablecoins", "get_stablecoin_summary", "get_peg_summary",
      "get_depeg_resolver", "get_dex_liquidity", "get_redemption_backstops", "get_yield_rankings", "get_yield_history", "get_blacklist_events", "get_mint_burn_flows", "get_tape_events",
      "get_stability_index", "get_chains", "get_digests",
    ];
    const openTools = [...anonTools, ...coreTools], allTools = [...anonTools, "get_risk_check", "get_compliance", ...coreTools];
    expect(allTools).toHaveLength(24);
    const cacheStore = new Map<string, Response>();
    const match = vi.fn(async (req: Request) => cacheStore.get(req.url)?.clone());
    const put = vi.fn(async (req: Request, res: Response) => { cacheStore.set(req.url, res.clone()); });
    vi.stubGlobal("caches", { default: { match, put } });
    const execCtx = { waitUntil: vi.fn((p: Promise<unknown>) => void p) } as unknown as ExecutionContext;
    const postMcp = (body: unknown, apiKey: AuthenticatedApiKey | null | undefined = commercial, headers: Record<string, string> = {}, trustedAdmin = false, d: D1Database = db) =>
      handleMcp(d, new Request(mcpUrl, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }), execCtx, apiKey, trustedAdmin);
    const mcpResult = async (res: Response) => ((await res.json()) as { result: { isError: boolean; structuredContent: McpContent & Record<string, unknown> } }).result;

    const initLatest = await postMcp(rpc(1, "initialize", { protocolVersion: "2026-07-28" }), null);
    expect([initLatest.status, ...hdr(initLatest, "Cache-Control", "Mcp-Session-Id")]).toEqual([200, "no-store", null]);
    await expect(initLatest.json()).resolves.toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "pharos", version: PUBLIC_API_CONTRACT_VERSION },
      instructions: expect.stringMatching(/get_safety_grades, get_dependency_graph, and get_dependency_scenarios.*Commercial or institutional keys also unlock get_risk_check and get_compliance\.$/) } });

    expect((await postMcp(rpc(20, "tools/list"), commercial, { "MCP-Protocol-Version": "2026-07-28" })).status).toBe(200);
    for (const [k, v] of [["MCP-Protocol-Version", "1999-01-01"], ["Mcp-Method", "tools/call"]] as const) expect((await postMcp(rpc(2, "tools/list"), commercial, { [k]: v })).status).toBe(400);
    const notif = await postMcp(rpc(null, "notifications/initialized"), null);
    expect([notif.status, await notif.text()]).toEqual([202, ""]);
    const batch = await postMcp([rpc(1, "ping")]);
    expect(batch.status).toBe(400); await expect(batch.json()).resolves.toMatchObject({ error: { code: -32600 } });
    expect((await postMcp("x".repeat(17 * 1024))).status).toBe(413);

    type ToolDef = { name: string; title: string; description: string; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown>; annotations: Record<string, boolean> };
    let tools: ToolDef[] = [];
    for (const [key, expected, admin] of [[commercial, allTools, false], [institutional, allTools, false], [freePartner, openTools, false], [donor, openTools, false], [null, anonTools, false], [null, allTools, true]] as const) {
      tools = ((await (await postMcp(rpc(3, "tools/list"), key, {}, admin)).json()) as { result: { tools: ToolDef[] } }).result.tools;
      expect(tools.map((t) => t.name)).toEqual(expected);
      expect(tools.every((t) => t.title && t.annotations.readOnlyHint && !t.annotations.destructiveHint && t.annotations.idempotentHint && !t.annotations.openWorldHint && t.inputSchema.additionalProperties === false && !("$schema" in t.inputSchema) && t.outputSchema.type === "object" && !("$schema" in t.outputSchema))).toBe(true);
    }
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    expect(tool("get_safety_report_card").inputSchema).toMatchObject({ required: ["stablecoin"], properties: { payout: { enum: ["assets"] } } });
    expect(tool("get_compliance").inputSchema).toMatchObject({ properties: { micaStatus: { enum: expect.arrayContaining(["authorized", "unreviewed"]) }, geniusStatus: { enum: expect.arrayContaining(["ppsi-approved", "unreviewed"]) } } });
    expect(Object.keys((tool("get_stablecoin_reserves").inputSchema.properties as Record<string, unknown>))).toEqual(["stablecoin"]);
    expect(["get_safety_grades", "get_safety_report_card", "get_compliance"].map((n) => tool(n).description.split(". ").pop()))
      .toEqual(["Available without an X-API-Key.", "Requires an X-API-Key.", "Requires a commercial or institutional X-API-Key."]);
    for (const p of ["/api/dex-liquidity-coin", "/api/redemption-backstop-coin", "/api/yield-rankings-coin"]) {
      expect([checkMcpRestPathAccess(commercial, p, false)?.response.status, checkMcpRestPathAccess(null, p, true)?.response.status]).toEqual([404, 404]);
    }

    const gradesAllRes = await postMcp(toolCall(31, "get_safety_grades"), null);
    expect(isMcpPlanDeniedResponse(gradesAllRes)).toBe(false);
    const gradesAll = (await gradesAllRes.json()) as { result: { structuredContent: { grades: Array<{ id: string; urn: string }>; total: number; nextOffset: number | null } } };
    expect(gradesAll.result).toMatchObject({ isError: false, _meta: { safetyScoreStatus: "current" }, content: [{ text: expect.stringMatching(/grades=3.*structuredContent/) }, { text: JSON.stringify(gradesAll.result.structuredContent) }] });
    expect(gradesAll.result.structuredContent).toMatchObject({ total: 3, nextOffset: null });
    expect(gradesAll.result.structuredContent.grades.map((g) => g.urn)).toEqual(["urn:pharos:coin:dai-makerdao", "urn:pharos:coin:usdc-circle", "urn:pharos:coin:usdt-tether"]);
    expect(await mcpResult(await postMcp(toolCall(32, "get_compliance", { id: "usdc-circle", includePreLaunch: false })))).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("cannot be combined") }] });
    expect(put).toHaveBeenCalledTimes(1);

    const call = async (name: string, args: Record<string, unknown> = {}, key: AuthenticatedApiKey | null | undefined = freePartner) => mcpResult(await postMcp(toolCall(50, name, args), key));
    expect((await call("get_safety_grades", { stablecoin: "usdc-circle" }, null)).structuredContent.grades).toEqual([expect.objectContaining({ id: "usdc-circle", urn: "urn:pharos:coin:usdc-circle", grade: "A-", score: 88 })]);
    expect((await call("get_safety_grades", { limit: 2, offset: 0 }, null)).structuredContent).toMatchObject({ total: 3, nextOffset: 2 });
    expect((await call("get_safety_grades", { symbol: "usdc", grade: "a-" }, null)).structuredContent.grades.map((g) => g.id)).toEqual(["usdc-circle"]);
    expect(await call("get_safety_grades", { stablecoin: "unknown-coin" }, null)).toMatchObject({ isError: true, _meta: { httpStatus: 404 } });
    expect(put).toHaveBeenCalledTimes(1);

    const rcRes = await postMcp(toolCall(4, "get_risk_check", { ids: ["usdc-circle"] }), commercial, { "MCP-Protocol-Version": "2025-11-25" });
    expect(isMcpPlanDeniedResponse(rcRes)).toBe(false);
    expect((await mcpResult(rcRes)).structuredContent.assets["usdc-circle"]).toMatchObject({ urn: "urn:pharos:coin:usdc-circle" });
    expect(await call("get_compliance", { id: "usdc-circle" }, institutional)).toMatchObject({ isError: false, structuredContent: { coin: { id: "usdc-circle", urn: "urn:pharos:coin:usdc-circle" } } });
    expect(await call("get_compliance", { id: "eurw-newrails" }, institutional)).toMatchObject({ isError: false, structuredContent: { coin: { id: "eurw-newrails", urn: "urn:pharos:coin:eurw-newrails" } } });
    const compAll = (await call("get_compliance", {}, institutional)).structuredContent as unknown as { coins: unknown[]; total: number; nextOffset: number | null };
    const compPage = (await call("get_compliance", { limit: 2, offset: 0 }, institutional)).structuredContent as unknown as { coins: unknown[]; total: number; nextOffset: number | null };
    expect([compAll.total > 50, compAll.coins.length === compAll.total, compAll.nextOffset, compPage.coins.length, compPage.nextOffset]).toEqual([true, true, null, 2, 2]);
    expect((await mcpResult(await postMcp(toolCall(50, "get_risk_check", { ids: ["usdc-circle"] }), null, {}, true))).isError).toBe(false);
    expect([put.mock.calls.length, cacheStore.size]).toEqual([3, 3]);

    for (const [name, url] of [["get_dex_liquidity", `${API}/dex-liquidity`], ["get_redemption_backstops", `${API}/redemption-backstops`]] as const) {
      expect((await call(name, { stablecoin: "usdc-circle" })).isError).toBe(false);
      expect(cacheStore.has(url)).toBe(false);
      const full = await call(name);
      expect([full.isError, Object.keys((full.structuredContent.coins as Record<string, unknown>)).sort()]).toEqual([false, ["usdc-circle", "usdt-tether"]]);
      expect(full.structuredContent).toMatchObject({ total: 2, nextOffset: null });
    }

    expect(await call("get_stablecoin_reserves", { stablecoin: "earnusd-lido" })).toMatchObject({ isError: false, _meta: { httpStatus: 200, dataFreshness: "fresh" }, structuredContent: { stablecoinId: "earnusd-lido", urn: "urn:pharos:coin:earnusd-lido", mode: "curated-fallback", source: "curated", reviewedAt: "2026-10-15" } });
    expect(await call("get_stablecoin_reserves", { stablecoin: "aeur-anchored-coins" })).toMatchObject({ isError: false, _meta: { httpStatus: 200, dataFreshness: "unknown", dataFreshnessReason: "curated-reserve-undated" }, structuredContent: { stablecoinId: "aeur-anchored-coins", urn: "urn:pharos:coin:aeur-anchored-coins", mode: "curated-fallback", source: "curated", reviewedAt: null } });
    expect(cacheStore.has(`${API}/stablecoin-reserves/earnusd-lido`)).toBe(false);
    expect((await call("get_stablecoin_reserves", { stablecoin: "earnusd-lido", includeTemplateFallback: true })).isError).toBe(true);
    const usdcMeta = WORKER_TRACKED_STABLECOINS.find((c) => c.id === "usdc-circle")!;
    const origSuspended = usdcMeta.liveReservesConfig?.suspended;
    try {
      if (usdcMeta.liveReservesConfig) usdcMeta.liveReservesConfig.suspended = { reason: "test-suspended", since: "2026-12-01" };
      expect(await call("get_stablecoin_reserves", { stablecoin: "usdc-circle" })).toMatchObject({ isError: true, _meta: { httpStatus: 404 } });
    } finally { if (usdcMeta.liveReservesConfig) usdcMeta.liveReservesConfig.suspended = origSuspended; }

    const rpcJson = async (method: string, params?: unknown, key: AuthenticatedApiKey | null = null, d: D1Database = db) => (await (await postMcp(rpc(70, method, params), key, {}, false, d)).json()) as Record<string, unknown>;
    const resUris = async (key: AuthenticatedApiKey | null = null) => ((await rpcJson("resources/list", undefined, key)).result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri);
    expect(await resUris()).toEqual(["urn:pharos:dataset:safety-grades", "urn:pharos:dataset:dependency-graph", "urn:pharos:dataset:stablecoin-cemetery", "urn:pharos:dataset:failure-scenarios"]);
    expect(await resUris(commercial)).toContain("urn:pharos:dataset:compliance-mica");
    expect(((await rpcJson("resources/templates/list", undefined, freePartner)).result as { resourceTemplates: Array<{ uriTemplate: string }> }).resourceTemplates.map((t) => t.uriTemplate)).toEqual(["urn:pharos:coin:{id}", "urn:pharos:digest:{date}", "urn:pharos:snapshot:{date}@{id}"]);
    expect(((await rpcJson("resources/read", { uri: "not-a-urn" })).error as { code: number }).code).toBe(-32602);
    const readUrn = async (uri: string, key: AuthenticatedApiKey | null = null, meta?: Record<string, unknown>, d: D1Database = db) =>
      JSON.parse(((await rpcJson("resources/read", meta ? { uri, _meta: meta } : { uri }, key, d)).result as { contents: Array<{ text: string }> }).contents[0].text);
    const { readFileSync } = await import("node:fs"); const { resolve } = await import("node:path");
    const readJson = (p: string) => JSON.parse(readFileSync(resolve(process.cwd(), p), "utf8"));
    const sortById = (rows: Array<{ coinId: string; reviewedAt: string }>) => [...rows].sort((a, b) => a.coinId.localeCompare(b.coinId));
    const expectedScenarios = sortById(partitionFailureScenarioDossiers(readJson("data/failure-scenarios.json"), WORKER_TRACKED_STABLECOINS, new Date(vi.getRealSystemTime())).published.map((p) => ({ coinId: p.coin.id, reviewedAt: p.reviewedAt })));
    const scenCatalog = (await readUrn("urn:pharos:dataset:failure-scenarios")) as { scenarios: Array<{ coinId: string; reviewedAt: string }> };
    expect((await readUrn("urn:pharos:dataset:stablecoin-cemetery", null, { progressToken: "p1" })).total).toBeGreaterThan(50);
    expect(sortById(scenCatalog.scenarios.map((s) => ({ coinId: s.coinId, reviewedAt: s.reviewedAt })))).toEqual(expectedScenarios);
    expect(await readUrn("urn:pharos:coin:usdc-circle", freePartner, { progressToken: "p2" })).toMatchObject({ id: "usdc-circle" });
    expect((await readUrn("urn:pharos:dataset:compliance-mica", commercial, { progressToken: "p3" })).coins.length).toBeGreaterThan(0);
    const deniedResource = await postMcp(rpc(77, "resources/read", { uri: "urn:pharos:dataset:compliance-mica", _meta: { progressToken: "p4" } }), freePartner);
    expect(isMcpPlanDeniedResponse(deniedResource)).toBe(true);
    await expect(deniedResource.json()).resolves.toMatchObject({ error: { code: -32001 } });

    const projScen = async (body: unknown, args: Record<string, unknown> = {}) =>
      (await (await projectDependencyScenariosResponse(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }), args)).json()) as Record<string, unknown>;
    expect(await projScen({ artifact: null, freshness: { status: "unavailable", reason: "artifact-missing" } })).toMatchObject({ total: null, nextOffset: null, freshness: { status: "unavailable", reason: "artifact-missing" } });
    expect(await projScen({ artifact: { scenarios: [] } })).toMatchObject({ total: 0, nextOffset: null });
    expect(await projScen({ artifact: { scenarios: [{ id: "s1", rootId: "usdc-circle", results: [{ assetId: "usdt-tether", deltaScore: null, publishedGrade: "B", modeledGrade: "B" }] }] } }, { stablecoin: "usdt-tether" })).toMatchObject({ total: 0, artifact: { scenarios: [] } });

    const dayTs = Date.parse("2026-12-18T08:00:00Z") / 1000, weeklyTs = Date.parse("2026-12-18T12:00:00Z") / 1000, olderTs = Date.parse("2026-12-17T08:00:00Z") / 1000;
    const mkDR = (id: number, ts: number, title: string, type: "daily" | "weekly", edition: number) => ({
      archive_id: id, archive_total: 3, archive_horizon: 3, archive_latest_ts: weeklyTs, digest_text: title, digest_title: title, generated_at: ts, digest_extended: null,
      input_data: JSON.stringify({ totalMcapUsd: 200e9 }), digest_meta: JSON.stringify({ type }), edition_number: edition,
    });
    const digestDb = mockD1([
      { match: "WHERE (generated_at, archive_id) < (?, ?)", rows: [mkDR(1, olderTs, "Older Daily", "daily", 1)] },
      { match: "FROM page LEFT JOIN daily_digest body", rows: [mkDR(3, weeklyTs, "Weekly Recap", "weekly", 1), mkDR(2, dayTs, "Daily Digest", "daily", 2)] },
      { match: "!= 'weekly'", first: { generated_at: dayTs, input_data: JSON.stringify({ totalMcapUsd: 199e9 }) }, rows: [] },
      { match: "= 'weekly'", first: { generated_at: weeklyTs, input_data: JSON.stringify({ totalMcapUsd: 200e9, weekStart: "2026-12-12", weekEnd: "2026-12-18", dailyDigests: [] }) }, rows: [] },
      { match: "FROM depeg_events_with_provenance", rows: [] }, { match: "COUNT(*) AS total_events", rows: [{ total_events: 0, valued_events: 0, known_amount_usd: 0 }] }, { match: "FROM blacklist_events", rows: [] },
    ]);
    const archP1 = (await mcpResult(await postMcp(toolCall(81, "get_digests", { mode: "archive", limit: 10 }), freePartner, {}, false, digestDb))).structuredContent as unknown as {
      digests: Array<{ urn: string; digestType: string }>; pageTotal: number; pagination: { total: number; nextCursor: string }; archiveCursor: string;
    };
    expect(archP1.digests.map((d) => [d.digestType, d.urn])).toEqual([["weekly", "urn:pharos:digest:2026-12-18-weekly"], ["daily", "urn:pharos:digest:2026-12-18"]]);
    expect([archP1.pageTotal, archP1.pagination.total, archP1.archiveCursor]).toEqual([2, 3, archP1.pagination.nextCursor]);
    const archP2 = (await mcpResult(await postMcp(toolCall(82, "get_digests", { mode: "archive", cursor: archP1.archiveCursor }), freePartner, {}, false, digestDb))).structuredContent as unknown as { digests: Array<{ urn: string }>; archiveCursor: string | null };
    expect([archP2.digests.map((d) => d.urn), archP2.archiveCursor]).toEqual([["urn:pharos:digest:2026-12-17"], null]);
    expect([(await readUrn("urn:pharos:digest:2026-12-18", freePartner, undefined, digestDb)).date, (await readUrn("urn:pharos:digest:2026-12-18-weekly", freePartner, undefined, digestDb)).date]).toEqual(["2026-12-18", "2026-12-18-weekly"]);

    match.mockClear();
    const anonCoreDeniedRes = await postMcp(toolCall(60, "resolve_stablecoin", { id: "usdc-circle" }), null);
    expect(isMcpPlanDeniedResponse(anonCoreDeniedRes)).toBe(false);
    expect(await mcpResult(anonCoreDeniedRes)).toMatchObject({ isError: true, _meta: { httpStatus: 401 }, structuredContent: { reason: "api_key_required", accessUrl: "https://pharos.watch/api/" } });
    expect(match).not.toHaveBeenCalled();

    for (const key of [freePartner, donor, null] as const) {
      if (key) {
        const openRes = await postMcp(toolCall(6, "resolve_stablecoin", { id: "usdc-circle" }), key);
        expect([isMcpPlanDeniedResponse(openRes), (await mcpResult(openRes)).isError]).toEqual([false, false]);
      }
      match.mockClear();
      for (const [name, args, restPath] of [["get_risk_check", { ids: ["usdc-circle"] }, "/api/risk-check"], ["get_compliance", { id: "usdc-circle" }, "/api/compliance/usdc-circle"], ["get_compliance", { id: "\uD800" }, "/api/compliance"]] as const) {
        const deniedRes = await postMcp(toolCall(7, name, args), key);
        expect(isMcpPlanDeniedResponse(deniedRes)).toBe(true);
        expect(await mcpResult(deniedRes)).toMatchObject({ isError: true, _meta: { httpStatus: 403 }, structuredContent: { reason: "plan_upgrade_required", requiredPlans: getEndpointRequiredKeyPlans(restPath) } });
      }
      expect(match).not.toHaveBeenCalled();
    }

    await expect((await postMcp(toolCall(8, "drop_tables"))).json()).resolves.toMatchObject({ error: { code: -32602 } });

    const { route: realRoute } = await import("../../router");
    const routedDenied = await realRoute({ url: new URL(mcpUrl), db, execCtx, trustedAdmin: false, apiKey: freePartner, request: new Request(mcpUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(toolCall(9, "get_risk_check", { ids: ["usdc-circle"] })) }) });
    expect([routedDenied?.status, Boolean(routedDenied && isMcpPlanDeniedResponse(routedDenied))]).toEqual([200, true]);

    const manifest = readJson("server.json"), card = readJson("public/.well-known/mcp/server-card.json");
    expect([manifest.name, manifest.description.length <= 100, card.name]).toEqual(["watch.pharos/pharos", true, manifest.name]);
    expect(card.repository).toEqual(manifest.repository);
    expect(manifest.remotes[0]).toMatchObject({ type: "streamable-http", url: mcpUrl, headers: [expect.objectContaining({ name: "X-API-Key", isRequired: false, isSecret: true })] });
    expect(card.remotes[0]).toMatchObject({ type: "streamable-http", url: mcpUrl, supportedProtocolVersions: ["2025-11-25", "2025-06-18", "2025-03-26"], headers: [expect.objectContaining({ name: "X-API-Key", isSecret: true })] });
    expect(readJson("public/.well-known/ai-catalog.json").entries).toContainEqual(expect.objectContaining({ url: "https://pharos.watch/.well-known/mcp/server-card.json", type: "application/mcp-server-card+json" }));
  });

  it("renders GET /api/badge/:id.svg across styles, themes, logos, dates, NR, held, stale, pipeline-gap, and 404 states without <style> blocks", async () => {
    resetBadgeLogoCacheForTest();
    const nowSec = freezeNow(), b = (d: D1Database, id: string, q = "", m = "GET") => handleSafetyBadge(d, id, new URL(`${API}/badge/${id}.svg${q}`), m);
    const esc = renderSafetyBadgeSvg({ kind: "rated", symbol: "A<B>&", name: 'Test "Coin"', grade: "A-", score: 88, asOfDate: "10 Dec 2026", logoDataUri: "javascript:alert(1)" }, { style: "card", theme: "light" });
    expect(esc).not.toMatch(/<style|style="|javascript:/);
    for (const s of ["A&lt;B&gt;&amp;", "88/100", "10 Dec 2026", "#047857"]) expect(esc).toContain(s);
    expect(renderSafetyBadgeSvg({ kind: "rated", symbol: "GHO", name: "GHO", grade: "B", score: 71, logoDataUri: "data:image/svg+xml;base64,PHN2Zy8+" }, { style: "card" }).match(/>GHO<\/text>/g)).toHaveLength(1);

    const { db } = buildRiskCheckMockDb(nowSec);
    const svgLogo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1"/></svg>';
    const webp = new TextEncoder().encode("RIFF\x10\0\0\0WEBPVP8 ");
    const spy = mockFetch([
      { match: `${SITE_ORIGIN}/logos/2-usdc.svg`, respond: () => new Response(svgLogo, { headers: { "Content-Type": "image/svg+xml" } }) },
      { match: `${SITE_ORIGIN}/logos/compact/5-dai-100.webp`, respond: () => new Response(webp, { headers: { "Content-Type": "image/webp" } }) },
      { match: `${SITE_ORIGIN}/logos/compact/173-buidl-100.webp`, respond: () => new Response("", { status: 404 }) },
      { match: `${SITE_ORIGIN}/logos/173-buidl.png`, respond: () => new Response("", { status: 404 }) },
    ], { requireMatch: true, strictUrl: true });

    const flatRes = await b(db, "usdc-circle");
    expect(spy).not.toHaveBeenCalled();
    expect([flatRes.status, ...hdr(flatRes, "Content-Type", "X-Safety-Score-Status", "X-Safety-Score-Generation")]).toEqual([200, "image/svg+xml; charset=utf-8", "current", "v9:test-gen-1"]);
    expect(flatRes.headers.get("Cache-Control")).toContain("s-maxage=");
    const flatSvg = await flatRes.text();
    expect(flatSvg).toContain("USDC"); expect(flatSvg).toContain("A-"); expect(flatSvg).not.toContain("<style");

    const cardSvg = await (await b(db, "usdc-circle", "?style=card&theme=dark")).text();
    expect(cardSvg).toContain(`data:image/svg+xml;base64,${btoa(svgLogo)}`);
    expect(cardSvg).toContain("18 Dec 2026"); expect(cardSvg).toContain("88/100");
    expect((await b(db, "usdc-circle", "?style=card&theme=light")).status).toBe(200);
    expect(await (await b(db, "dai-makerdao", "?style=card&theme=light", "HEAD")).text()).toBe("");
    expect(spy).toHaveBeenCalledTimes(1);

    const nrRes = await b(db, "dai-makerdao", "?style=card&theme=light");
    expect(nrRes.status).toBe(200); expect(nrRes.headers.get("Cache-Control")).toContain("s-maxage=");
    const nrSvg = await nrRes.text();
    for (const s of ["NR", "Not rated", "data:image/webp;base64,", "18 Dec 2026"]) expect(nrSvg).toContain(s);

    const gapRes = await b(db, "usdt-tether");
    expect([gapRes.status, ...hdr(gapRes, "Cache-Control", "X-Badge-Reason")]).toEqual([200, "no-store", "pipeline-gap"]);
    expect(await gapRes.text()).toContain("Unavailable");

    const heldRes = await b(buildRiskCheckMockDb(nowSec, { heldSafety: true }).db, "usdc-circle");
    expect([heldRes.status, ...hdr(heldRes, "Cache-Control", "X-Safety-Score-Status", "X-Badge-Reason")]).toEqual([200, "no-store", "held", "v9-publication-held"]);
    const heldSvg = await heldRes.text();
    expect(heldSvg).toContain("Unavailable"); expect(heldSvg).not.toMatch(/88\/100|A-/);

    vi.setSystemTime((nowSec + 100_000) * 1000);
    const staleRes = await b(db, "usdc-circle");
    expect([staleRes.status, ...hdr(staleRes, "Cache-Control", "X-Safety-Score-Status")]).toEqual([200, "no-store", "stale"]);
    expect(await staleRes.text()).toContain("Unavailable");

    const fundFlat = await b(db, "buidl-blackrock");
    expect([fundFlat.status, fundFlat.headers.get("X-Badge-Reason")]).toEqual([200, "tokenized-fund-not-graded"]);
    const fundFlatSvg = await fundFlat.text();
    expect(fundFlatSvg).toContain("Not graded"); expect(fundFlatSvg).not.toContain("/100");
    const fundCardSvg = await (await b(db, "buidl-blackrock", "?style=card&theme=light")).text();
    for (const s of ["Tokenized fund", "Not graded", ">BUID</text>"]) expect(fundCardSvg).toContain(s);
    expect((await b(db, "nonexistent-coin")).status).toBe(404);
  });
});
