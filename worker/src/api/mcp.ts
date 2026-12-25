import { SAFETY_SCORE_METHODOLOGY_VERSION_LABEL } from "@shared/lib/methodology-versions/safety-score";
import { z } from "zod";
import { API_KEY_PLAN_VALUES, type ApiKeyPlan } from "@pharos/contracts/api-keys";
import { API_PATHS, SNAPSHOT_DATE_PATTERN, getEndpointRequiredKeyPlans, getPublicApiAccess } from "@shared/lib/api-endpoints";
import { RESOLVE_MAX_CONTRACTS, RISK_CHECK_MAX_ASSETS } from "@shared/lib/api-endpoints/queries";
import { parsePharosUrn } from "@shared/lib/citation/urn";
import { PUBLIC_API_CONTRACT_VERSION } from "@shared/lib/public-api-contract";
import { API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  GENIUS_AUTHORIZATION_STATUS_VALUES,
  MICA_STATUS_VALUES,
  MICA_TOKEN_TYPE_VALUES,
} from "@shared/types/compliance-vocabulary";
import { ListingClassSchema } from "@shared/types/stablecoin-taxonomy";
import { createEdgeCacheContext, readEdgeCache, writeEdgeCache } from "../handlers/http/edge-cache";
import { checkApiKeyEndpointEntitlement, formatRequiredKeyPlansLabel, markMcpPlanDeniedResponse } from "../handlers/http/gates";
import type { AuthenticatedApiKey } from "../lib/api-key-core";
import { readRequestTextBounded } from "../lib/api-json-body";
import { finalizeProducerClockResponse, jsonResponse, scopeResponseEtag } from "../lib/api-response";
import { JsonRpcRequestSchema, MCP_MAX_BODY_BYTES } from "../lib/mcp-protocol";
import { logWorkerEvent } from "../lib/structured-log";
import { safetyScoreResponsePolicy } from "../lib/safety-score-v9/http-response";
import {
  buildApprovedFailureScenariosResourceResponse,
  buildCuratedReserveFallbackResponse,
  buildStablecoinCemeteryResourceResponse,
  projectChainsResponse,
  projectComplianceResponse,
  projectDepegEventsResponse,
  projectDepegResolverResponse,
  projectDependencyGraphResponse,
  projectDependencyScenariosResponse,
  projectDexLiquidityResponse,
  projectDigestsResponse,
  projectListStablecoinsResponse,
  projectMintBurnFlowsResponse,
  projectPegSummaryResponse,
  projectRedemptionBackstopsResponse,
  projectReportCardDetailResponse,
  projectResolveResponse,
  projectRiskCheckResponse,
  projectSafetyGradesResponse,
  projectStressSignalsResponse,
  projectTapeEventsResponse,
  projectYieldRankingsResponse,
  safeCoinUrn,
  transformJsonResponse,
} from "./mcp-projections";

const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
const ACCEPTED_MCP_HEADER_VERSIONS = [
  "2026-07-28",
  ...SUPPORTED_MCP_PROTOCOL_VERSIONS,
] as const;
const DEFAULT_NEGOTIATED_PROTOCOL_VERSION = "2025-11-25";
const DEFAULT_ASSUMED_HEADER_VERSION = "2025-03-26";
const SUPPORTED_VERSION_SET = new Set<string>(SUPPORTED_MCP_PROTOCOL_VERSIONS);
const ACCEPTED_HEADER_VERSION_SET = new Set<string>(ACCEPTED_MCP_HEADER_VERSIONS);

const NO_STORE_JSON_HEADERS = {
  "Cache-Control": "no-store",
};

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const McpTransportMetaSchema = z.object({
  httpStatus: z.number().int(),
  safetyScoreStatus: z.string().optional(),
  safetyScoreGeneration: z.string().optional(),
  dataUpdatedAt: z.string().optional(),
  dataAge: z.string().optional(),
  dataFreshness: z.string().optional(),
  dataFreshnessBudget: z.string().optional(),
  dataFreshnessReason: z.string().optional(),
  warning: z.string().optional(),
}).passthrough();

const McpToolOutputSchema = z.object({
  _transport: McpTransportMetaSchema,
}).passthrough();

const stablecoinIdArg = (description: string) => z.string().trim().min(1).describe(description);
const limitArg = (max: number, defaultValue: number) =>
  z.number().int().min(1).max(max).describe(`Max rows to return (default ${defaultValue}, max ${max}).`).optional();
const offsetArg = () =>
  z.number().int().min(0).describe("Zero-based pagination offset (default 0).").optional();

const MICA_STATUS_FILTER_VALUES = [...MICA_STATUS_VALUES, "unreviewed"] as const;
const GENIUS_STATUS_FILTER_VALUES = [...GENIUS_AUTHORIZATION_STATUS_VALUES, "unreviewed"] as const;

const SafetyGradesToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID (for example usdc-circle) to return a single coin's grade entry.").optional(),
  symbol: z.string().trim().min(1).describe("Optional case-insensitive ticker symbol filter (for example USDC).").optional(),
  name: z.string().trim().min(1).describe("Optional case-insensitive substring match against stablecoin name.").optional(),
  grade: z.string().trim().min(1).describe("Optional Safety Score grade filter (for example A-, B+, NR).").optional(),
  ratingStatus: z.enum(["rated", "not-rated", "pipeline-gap"]).describe("Optional Safety Score rating status filter.").optional(),
  listingClass: ListingClassSchema.describe("Optional Listing Policy 2.0 classification filter.").optional(),
  limit: z.number().int().min(1).max(500).describe("Optional page size (omit to return all matching grades).").optional(),
  offset: offsetArg(),
}).strict();

const DependencyGraphToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional focal stablecoin ID to return its 1-hop dependency neighborhood.").optional(),
  direction: z.enum(["both", "upstream", "downstream"]).describe("Neighborhood direction when stablecoin is set (default both).").optional(),
  limit: limitArg(100, 50),
  offset: offsetArg(),
}).strict();

const DependencyScenariosToolArgsSchema = z.object({
  scenarioId: z.string().trim().min(1).describe("Optional scenario ID filter.").optional(),
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID to filter scenarios involving that asset.").optional(),
  onlyAffected: z.boolean().describe("When true (default), omit unaffected rows from each scenario.").optional(),
  limit: limitArg(50, 25),
  offset: offsetArg(),
}).strict();

const ResolveToolArgsSchema = z.object({
  chain: z.string().trim().min(1).describe("Canonical chain ID, alias, numeric EVM ID, or CAIP-2 eip155:<id>.").optional(),
  address: z.string().trim().min(1).describe("On-chain contract address.").optional(),
  id: stablecoinIdArg("Canonical Pharos stablecoin ID (for example usdc-circle).").optional(),
  geckoId: z.string().trim().min(1).describe("CoinGecko ID (for example usd-coin).").optional(),
  contracts: z.array(z.string().trim().min(1)).max(RESOLVE_MAX_CONTRACTS)
    .describe(`Batch of chain:address tuples (up to ${RESOLVE_MAX_CONTRACTS}).`).optional(),
}).strict();

const RiskCheckToolArgsSchema = z.object({
  ids: z.array(z.string().trim().min(1)).max(RISK_CHECK_MAX_ASSETS)
    .describe("Canonical Pharos stablecoin IDs (for example ['usdc-circle', 'usdt-tether']).").optional(),
  contracts: z.array(z.string().trim().min(1)).max(RISK_CHECK_MAX_ASSETS)
    .describe("Chain:address tuples (for example ['ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48']).").optional(),
}).strict();

const ComplianceToolArgsSchema = z.object({
  id: stablecoinIdArg("Optional canonical Pharos stablecoin ID for a single-coin dossier.").optional(),
  regime: z.enum(["mica", "genius", "all"]).optional(),
  micaStatus: z.enum(MICA_STATUS_FILTER_VALUES).optional(),
  geniusStatus: z.enum(GENIUS_STATUS_FILTER_VALUES).optional(),
  tokenType: z.enum(MICA_TOKEN_TYPE_VALUES).optional(),
  peg: z.string().trim().min(1).describe("Peg currency code (for example USD or EUR).").optional(),
  includePreLaunch: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).describe("Optional page size (omit to return all matching compliance rows; response includes total and nextOffset).").optional(),
  offset: offsetArg(),
}).strict();

// Mirrors the keyed /api/report-cards/v9-detail query contract and its opt-ins.
const SafetyReportCardToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Canonical Pharos stablecoin ID (for example usdc-circle)."),
  freshness: z.enum(["operands"]).describe("Opt into the selected card's pillarFreshness operands.").optional(),
  payout: z.enum(["assets"]).describe("Opt into payoutAssets and costEvidence on the accepted primary Exit capacity.").optional(),
  reserveAdmission: z.enum(["diagnostics"]).describe("Opt into reserveCompositionAdmission diagnostics.").optional(),
}).strict();

const DepegEventsToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID filter.").optional(),
  active: z.boolean().describe("When true, return only currently active depeg incidents.").optional(),
  limit: limitArg(50, 20),
  cursor: z.string().trim().min(1).describe("Opaque pagination cursor from a previous call.").optional(),
  includePending: z.boolean().describe("Include pending unconfirmed incidents.").optional(),
}).strict();

const StressSignalsToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID.").optional(),
  days: z.number().int().min(1).max(90).describe("History window in days when stablecoin is set (default 7, max 90).").optional(),
  band: z.enum(["CALM", "WATCH", "ALERT", "WARNING", "DANGER"]).describe("Optional DEWS band filter in universe mode.").optional(),
  limit: limitArg(100, 50),
  offset: offsetArg(),
}).strict();

const StablecoinReservesToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Canonical Pharos stablecoin ID."),
}).strict();

const ListStablecoinsToolArgsSchema = z.object({
  pegCurrency: z.string().trim().min(1).describe("Optional peg currency filter (for example USD, EUR, GOLD).").optional(),
  backing: z.string().trim().min(1).describe("Optional backing classification filter (for example rwa-backed, crypto-backed, algorithmic).").optional(),
  governance: z.string().trim().min(1).describe("Optional governance model filter (for example centralized, centralized-dependent, decentralized).").optional(),
  listingClass: ListingClassSchema.describe("Optional Listing Policy 2.0 classification filter.").optional(),
  minMcapUsd: z.number().finite().min(0).describe("Optional minimum observed circulating supply in USD.").optional(),
  q: z.string().trim().min(1).describe("Optional case-insensitive substring query against id, symbol, or name.").optional(),
  sortBy: z.enum(["mcap", "deviation", "name"]).describe("Sort order (default mcap).").optional(),
  limit: limitArg(100, 25),
  offset: offsetArg(),
}).strict();

const StablecoinSummaryToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Canonical Pharos stablecoin ID (for example usdc-circle)."),
}).strict();

const PegSummaryToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID filter.").optional(),
  activeDepegOnly: z.boolean().describe("When true, return only coins with an active depeg.").optional(),
  pegCurrency: z.string().trim().min(1).describe("Optional peg currency code filter (for example USD, EUR).").optional(),
  minAbsDeviationBps: z.number().finite().min(0).describe("Optional minimum absolute peg deviation in basis points.").optional(),
  limit: limitArg(100, 25),
  offset: offsetArg(),
}).strict();

const DepegResolverToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID filter.").optional(),
  limit: limitArg(50, 25),
  offset: offsetArg(),
}).strict();

const DexLiquidityToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID for single-coin DEX liquidity.").optional(),
  minTvlUsd: z.number().finite().min(0).describe("Optional minimum DEX TVL in USD in universe mode.").optional(),
  coverageClass: z.string().trim().min(1).describe("Optional liquidity coverage class filter in universe mode.").optional(),
  includeExitRoutes: z.boolean().describe("When true, include detailed exitRouteObservations (default false).").optional(),
  limit: limitArg(100, 25),
  offset: offsetArg(),
}).strict();

const RedemptionBackstopsToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID for single-coin redemption backstop.").optional(),
  routeFamily: z.string().trim().min(1).describe("Optional redemption route family filter in universe mode.").optional(),
  accessModel: z.string().trim().min(1).describe("Optional redemption access model filter in universe mode.").optional(),
  limit: limitArg(100, 25),
  offset: offsetArg(),
}).strict();

const YieldRankingsToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID filter.").optional(),
  yieldType: z.string().trim().min(1).describe("Optional yield type filter.").optional(),
  minTvlUsd: z.number().finite().min(0).describe("Optional minimum source TVL in USD.").optional(),
  detailed: z.boolean().describe("When true, return full detailed yield fields (requires stablecoin).").optional(),
  limit: limitArg(100, 25),
  offset: offsetArg(),
}).strict();

const YieldHistoryToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Canonical Pharos stablecoin ID."),
  days: z.number().int().min(1).max(365).describe("History window in days (default 30, max 365).").optional(),
  mode: z.enum(["best", "source"]).describe("History selection mode: best (default) or source.").optional(),
  sourceKey: z.string().trim().min(1).describe("Specific yield sourceKey (implies mode=source).").optional(),
}).strict();

const BlacklistEventsToolArgsSchema = z.object({
  stablecoin: z.string().trim().min(1).describe("Optional uppercase stablecoin symbol filter (for example USDC, USDT).").optional(),
  chainId: z.string().trim().min(1).describe("Optional canonical chain ID filter.").optional(),
  eventType: z.enum(["blacklist", "unblacklist", "destroy"]).describe("Optional freeze event type filter.").optional(),
  address: z.string().trim().min(1).describe("Optional address substring query.").optional(),
  sortBy: z.enum(["date", "stablecoin", "chain", "event"]).describe("Sort field (default date).").optional(),
  sortDirection: z.enum(["asc", "desc"]).describe("Sort direction (default desc).").optional(),
  limit: limitArg(50, 20),
  cursor: z.string().trim().min(1).describe("Opaque pagination cursor from a previous call.").optional(),
}).strict();

const MintBurnFlowsToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID for per-coin flows.").optional(),
  hours: z.number().int().min(1).max(720).describe("Lookback window in hours (default 24, max 720).").optional(),
  includeHourly: z.boolean().describe("When true, include dense hourly buckets (default false).").optional(),
  limit: limitArg(100, 25),
  offset: offsetArg(),
}).strict();

const TapeEventsToolArgsSchema = z.object({
  event: z.string().trim().min(1).describe("Optional single tape event ID permalink lookup.").optional(),
  type: z.array(z.string().trim().min(1)).max(20).describe("Optional event type slugs or prefix wildcards.").optional(),
  class: z.array(z.string().trim().min(1)).max(20).describe("Optional event class filters.").optional(),
  coin: z.array(stablecoinIdArg("Canonical Pharos stablecoin ID.")).max(20).describe("Optional stablecoin ID filters.").optional(),
  pegCurrency: z.string().trim().min(1).describe("Optional peg currency filter.").optional(),
  chain: z.string().trim().min(1).describe("Optional chain filter.").optional(),
  severityFloor: z.enum(["info", "notice", "warning", "severe", "critical"]).describe("Optional minimum event severity.").optional(),
  since: z.number().int().positive().describe("Optional inclusive lower timestamp bound.").optional(),
  until: z.number().int().positive().describe("Optional upper timestamp bound.").optional(),
  q: z.string().trim().min(1).describe("Optional text search query.").optional(),
  limit: limitArg(50, 20),
  cursor: z.string().trim().min(1).describe("Opaque pagination cursor from a previous call.").optional(),
}).strict();

const StabilityIndexToolArgsSchema = z.object({
  detail: z.boolean().describe("When true, include component history and headline aggregates (default false).").optional(),
  days: z.number().int().min(30).max(365).describe("History window in days when detail=true (default 30, range 30..365).").optional(),
}).strict();

const ChainsToolArgsSchema = z.object({
  chain: z.string().trim().min(1).describe("Optional canonical chain ID for single-chain coin breakdown.").optional(),
  limit: limitArg(100, 25),
  offset: offsetArg(),
}).strict();

const DigestsToolArgsSchema = z.object({
  mode: z.enum(["latest", "archive", "snapshot"]).describe("Digest query mode: latest (default), archive, or snapshot (requires date).").optional(),
  date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}(-weekly)?$/, "Expected YYYY-MM-DD or YYYY-MM-DD-weekly")
    .describe("Date for snapshot mode (YYYY-MM-DD or YYYY-MM-DD-weekly).").optional(),
  limit: limitArg(50, 10),
  offset: offsetArg(),
  cursor: z.string().trim().min(1).describe("Opaque archive cursor from pagination.nextCursor (archiveCursor) to fetch the next 365-row history chunk; limit/offset slice within the current chunk.").optional(),
}).strict();

/**
 * Single tool authority: name, title, Zod argument contract (the published JSON
 * Schema is derived from it), and the public REST path whose route policy gates it.
 */
const MCP_TOOL_DEFINITIONS = [
  // Keyless tier (3 tools)
  {
    name: "get_safety_grades",
    title: "Safety Score Grades",
    description:
      "Fetch current Safety Score grades, scores, and rating status for all tracked stablecoins or filtered by stablecoin, symbol, name, grade, ratingStatus, or listingClass.",
    args: SafetyGradesToolArgsSchema,
    restPath: API_PATHS.safetyGrades(),
  },
  {
    name: "get_dependency_graph",
    title: "Stablecoin Dependency Graph",
    description:
      "Fetch the Safety Score V9 dependency graph across tracked stablecoins or a 1-hop upstream/downstream neighborhood for one focal stablecoin.",
    args: DependencyGraphToolArgsSchema,
    restPath: API_PATHS.dependencyGraph(),
  },
  {
    name: "get_dependency_scenarios",
    title: "Modeled Dependency Contagion Scenarios",
    description:
      "Fetch hypothetical dependency contagion shock scenarios and impacted coin score deltas from the current V9 scenario artifact.",
    args: DependencyScenariosToolArgsSchema,
    restPath: API_PATHS.dependencyScenarios(),
  },
  // Commercial / Institutional tier (2 tools)
  {
    name: "get_risk_check",
    title: "Unified Multi-Signal Risk Check",
    description:
      `Fetch a unified risk-gate snapshot for up to ${RISK_CHECK_MAX_ASSETS} stablecoins by canonical ID or chain:address contract: Safety Score and pillars, DEWS, peg/depeg state, DDR outlook, DEX liquidity, redemption backstop, freeze controls, and MiCA/GENIUS compliance.`,
    args: RiskCheckToolArgsSchema,
    restPath: API_PATHS.riskCheck(),
  },
  {
    name: "get_compliance",
    title: "MiCA and GENIUS Compliance Assessment",
    description:
      "Read structured EU MiCA and U.S. GENIUS Act compliance assessments for one canonical stablecoin ID or across the tracked stablecoin registry with optional filters and optional limit/offset pagination (returns total and nextOffset; omit limit to return all matching rows).",
    args: ComplianceToolArgsSchema,
    restPath: API_PATHS.compliance(),
  },
  // Any authenticated API key tier (19 tools)
  {
    name: "resolve_stablecoin",
    title: "Resolve Stablecoin Contract or ID",
    description:
      "Resolve a contract address (with or without chain), a batch of chain:address tuples, a canonical Pharos ID, or a CoinGecko ID to Pharos stablecoin identities and deployments.",
    args: ResolveToolArgsSchema,
    restPath: API_PATHS.resolve(),
  },
  {
    name: "get_safety_report_card",
    title: "Safety Score Report Card Detail",
    description:
      `Fetch the compact Safety Score ${SAFETY_SCORE_METHODOLOGY_VERSION_LABEL} report card detail for one canonical stablecoin ID, including pillar scores, evidence, and publication freshness.`,
    args: SafetyReportCardToolArgsSchema,
    restPath: new URL(API_PATHS.reportCardsV9Detail("usdc-circle"), API_ORIGIN).pathname,
  },
  {
    name: "get_depeg_events",
    title: "Depeg Incidents",
    description:
      "Fetch active or historical depeg incidents with bounded pagination (default 20, max 50 rows per call).",
    args: DepegEventsToolArgsSchema,
    restPath: API_PATHS.depegEvents(),
  },
  {
    name: "get_stress_signals",
    title: "DEWS Stress Signals",
    description:
      "Fetch DEWS early-warning stress signals for the stablecoin universe (filterable by band) or one stablecoin with bounded history.",
    args: StressSignalsToolArgsSchema,
    restPath: API_PATHS.stressSignals(),
  },
  {
    name: "get_stablecoin_reserves",
    title: "Stablecoin Reserve Composition",
    description:
      "Fetch live reserve composition and provenance for a live-reserve-enabled stablecoin, or curated reserve composition for curated-only stablecoins without live feeds.",
    args: StablecoinReservesToolArgsSchema,
    restPath: API_PATHS.stablecoinReserves("usdc-circle"),
  },
  {
    name: "list_stablecoins",
    title: "List Tracked Stablecoins",
    description:
      "List tracked stablecoins with compact price, peg, circulating supply, and chain counts, supporting peg, backing, governance, listingClass, market-cap, search, and sort filters.",
    args: ListStablecoinsToolArgsSchema,
    restPath: API_PATHS.stablecoins(),
  },
  {
    name: "get_stablecoin_summary",
    title: "Stablecoin Price and Supply Summary",
    description:
      "Fetch a single stablecoin's observed price, confidence, circulating supply by peg bucket, and 1d/7d/30d supply deltas.",
    args: StablecoinSummaryToolArgsSchema,
    restPath: API_PATHS.stablecoinSummary("usdc-circle"),
  },
  {
    name: "get_peg_summary",
    title: "Peg Stability and Deviation Summary",
    description:
      "Fetch market-wide peg stability summary metrics and filtered per-coin peg scores, active depeg flags, and current deviations.",
    args: PegSummaryToolArgsSchema,
    restPath: API_PATHS.pegSummary(),
  },
  {
    name: "get_depeg_resolver",
    title: "Active Depeg Duration and Recovery Outlook",
    description:
      "Fetch calibrated Depeg Duration and Recovery (DDR) forecasts and resolution tiers for currently active depegs.",
    args: DepegResolverToolArgsSchema,
    restPath: API_PATHS.depegResolver(),
  },
  {
    name: "get_dex_liquidity",
    title: "DEX Liquidity Depth and Pool Quality",
    description:
      "Fetch DEX liquidity TVL, volume, pool quality scores, and coverage for one stablecoin or a filtered universe page.",
    args: DexLiquidityToolArgsSchema,
    restPath: API_PATHS.dexLiquidity(),
  },
  {
    name: "get_redemption_backstops",
    title: "Primary Redemption Backstops",
    description:
      "Fetch primary-market redemption route scores, access models, settlement models, and capacity bounds for one stablecoin or a filtered universe page.",
    args: RedemptionBackstopsToolArgsSchema,
    restPath: API_PATHS.redemptionBackstops(),
  },
  {
    name: "get_yield_rankings",
    title: "Stablecoin Yield Rankings",
    description:
      "Fetch Pharos Yield Score (PYS) rankings, APYs, source TVL, and safety hydration across yield-bearing stablecoins.",
    args: YieldRankingsToolArgsSchema,
    restPath: API_PATHS.yieldRankings(),
  },
  {
    name: "get_yield_history",
    title: "Stablecoin Yield History",
    description:
      "Fetch historical APY, TVL, and publish-time PYS observations for one stablecoin in best-source or specific sourceKey mode.",
    args: YieldHistoryToolArgsSchema,
    restPath: API_PATHS.yieldHistoryBase(),
  },
  {
    name: "get_blacklist_events",
    title: "Issuer Freeze and Blacklist Events",
    description:
      "Fetch issuer freeze, unfreeze, and destroy events with cursor pagination and symbol, chain, eventType, or address filters.",
    args: BlacklistEventsToolArgsSchema,
    restPath: API_PATHS.blacklist(),
  },
  {
    name: "get_mint_burn_flows",
    title: "Mint and Burn Issuance Flows",
    description:
      "Fetch aggregate or per-coin on-chain mint and burn issuance volumes, net flows, and valuation/scan coverage.",
    args: MintBurnFlowsToolArgsSchema,
    restPath: API_PATHS.mintBurnFlowsBase(),
  },
  {
    name: "get_tape_events",
    title: "Unified Risk Tape Event Feed",
    description:
      "Fetch chronological Pharos Risk Tape events filtered by event ID, type, class, coin, pegCurrency, chain, severityFloor, time range, or search query.",
    args: TapeEventsToolArgsSchema,
    restPath: API_PATHS.events(),
  },
  {
    name: "get_stability_index",
    title: "Pharos Stability Index",
    description:
      "Fetch the Pharos Stability Index (PSI) current score, condition band, components, and bounded daily history.",
    args: StabilityIndexToolArgsSchema,
    restPath: API_PATHS.stabilityIndex(),
  },
  {
    name: "get_chains",
    title: "Per-Chain Stablecoin Distribution and Health",
    description:
      "Fetch per-chain stablecoin supply, dominance, and health scores, or a single chain's paginated stablecoin breakdown.",
    args: ChainsToolArgsSchema,
    restPath: API_PATHS.chains(),
  },
  {
    name: "get_digests",
    title: "Daily and Weekly Market Digests",
    description:
      "Fetch the latest Pharos daily digest, a paginated digest archive, or a dated digest snapshot.",
    args: DigestsToolArgsSchema,
    restPath: API_PATHS.dailyDigest(),
  },
] as const satisfies readonly { name: string; title: string; description: string; args: z.ZodObject; restPath: string }[];

type McpToolName = (typeof MCP_TOOL_DEFINITIONS)[number]["name"];
type McpToolAccess = { kind: "keyless" } | { kind: "any-key" } | { kind: "plans"; plans: readonly ApiKeyPlan[] };

const MCP_TOOL_REST_PATH: Record<string, string> = Object.fromEntries(
  MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool.restPath]),
);

interface McpStaticResourceDefinition {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: "application/json";
  /** Backing public REST path for access gating, or null for exempt static curated resources. */
  restPath: string | null;
}

interface McpResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  title: string;
  description: string;
  mimeType: "application/json";
  restPath: string;
}

const MCP_STATIC_RESOURCES: readonly McpStaticResourceDefinition[] = [
  {
    uri: "urn:pharos:dataset:safety-grades",
    name: "safety-grades",
    title: "Safety Score Grades Dataset",
    description: "Current Safety Score V9 grades and rating status across tracked stablecoins.",
    mimeType: "application/json",
    restPath: API_PATHS.safetyGrades(),
  },
  {
    uri: "urn:pharos:dataset:dependency-graph",
    name: "dependency-graph",
    title: "Stablecoin Dependency Graph Dataset",
    description: "Current Safety Score V9 dependency graph nodes, edges, and common-mode groups.",
    mimeType: "application/json",
    restPath: API_PATHS.dependencyGraph(),
  },
  {
    uri: "urn:pharos:dataset:stablecoin-cemetery",
    name: "stablecoin-cemetery",
    title: "Stablecoin Cemetery Dataset",
    description: "Curated public catalog of defunct, depegged, discontinued, and abandoned stablecoins.",
    mimeType: "application/json",
    restPath: null,
  },
  {
    uri: "urn:pharos:dataset:failure-scenarios",
    name: "failure-scenarios",
    title: "Approved Failure Scenarios Catalog",
    description: "Public catalog of maintainer-approved hypothetical failure scenario dossiers on pharos.watch.",
    mimeType: "application/json",
    restPath: null,
  },
  {
    uri: "urn:pharos:digest:latest",
    name: "digest-latest",
    title: "Latest Daily Digest",
    description: "Most recent published Pharos daily stablecoin market digest.",
    mimeType: "application/json",
    restPath: API_PATHS.dailyDigest(),
  },
  {
    uri: "urn:pharos:dataset:compliance-mica",
    name: "compliance-mica",
    title: "EU MiCA Compliance Dataset",
    description: "Structured EU MiCA compliance assessments across tracked stablecoins.",
    mimeType: "application/json",
    restPath: API_PATHS.compliance(),
  },
  {
    uri: "urn:pharos:dataset:compliance-genius-act",
    name: "compliance-genius-act",
    title: "U.S. GENIUS Act Compliance Dataset",
    description: "Structured U.S. GENIUS Act compliance assessments across tracked stablecoins.",
    mimeType: "application/json",
    restPath: API_PATHS.compliance(),
  },
] as const;

const MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplateDefinition[] = [
  {
    uriTemplate: "urn:pharos:coin:{id}",
    name: "coin-summary",
    title: "Stablecoin Price and Supply Summary",
    description: "Live price, supply buckets, and 1d/7d/30d supply deltas for a canonical Pharos stablecoin ID.",
    mimeType: "application/json",
    restPath: API_PATHS.stablecoinSummary("usdc-circle"),
  },
  {
    uriTemplate: "urn:pharos:digest:{date}",
    name: "digest-by-date",
    title: "Dated Digest Snapshot",
    description: "Published Pharos digest snapshot for a UTC date (YYYY-MM-DD or YYYY-MM-DD-weekly).",
    mimeType: "application/json",
    restPath: API_PATHS.digestSnapshotBase(),
  },
  {
    uriTemplate: "urn:pharos:snapshot:{date}@{id}",
    name: "snapshot-coin",
    title: "Historical Daily Coin Snapshot",
    description: "Immutable daily public snapshot projection for one stablecoin on a UTC date (YYYY-MM-DD).",
    mimeType: "application/json",
    restPath: API_PATHS.snapshotCoin("2026-11-01", "usdc-circle"),
  },
] as const;

/** Route policy (publicApiAccess + requiredKeyPlans) is the only access authority. */
function getMcpToolAccess(restPath: string): McpToolAccess {
  const plans = getEndpointRequiredKeyPlans(restPath);
  if (plans && plans.length > 0) return { kind: "plans", plans };
  return getPublicApiAccess(restPath) === "exempt" ? { kind: "keyless" } : { kind: "any-key" };
}

function describeMcpToolAccess(access: McpToolAccess): string {
  if (access.kind === "keyless") return "Available without an X-API-Key.";
  if (access.kind === "any-key") return "Requires an X-API-Key.";
  return `Requires a ${formatRequiredKeyPlansLabel(access.plans)} X-API-Key.`;
}

function joinToolNames(names: readonly string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

function buildMcpInstructions(): string {
  const keyless: string[] = [];
  const anyKey: string[] = [];
  const planGated = new Map<string, string[]>();
  for (const tool of MCP_TOOL_DEFINITIONS) {
    const access = getMcpToolAccess(tool.restPath);
    if (access.kind === "keyless") keyless.push(tool.name);
    else if (access.kind === "any-key") anyKey.push(tool.name);
    else {
      const label = formatRequiredKeyPlansLabel(access.plans);
      planGated.set(label, [...(planGated.get(label) ?? []), tool.name]);
    }
  }
  const keyLabel = `supporter, ${formatRequiredKeyPlansLabel(API_KEY_PLAN_VALUES)}`;
  const parts = [
    "Pharos stablecoin risk, compliance, market, and contract-resolution server. All tools and URN resources are read-only and preserve response freshness metadata (_meta and _transport headers).",
    `Without an X-API-Key, only ${joinToolNames(keyless)} ${keyless.length === 1 ? "is" : "are"} available along with exempt URN datasets.`,
    `Pass an X-API-Key header (${keyLabel} from ${SITE_ORIGIN}/api/) to unlock ${joinToolNames(anyKey)}.`,
    ...[...planGated].map(([label, names]) =>
      `${label.charAt(0).toUpperCase()}${label.slice(1)} keys also unlock ${joinToolNames(names)}.`),
  ];
  return parts.join(" ");
}

interface McpToolManifestEntry {
  name: McpToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: typeof READ_ONLY_TOOL_ANNOTATIONS;
}

let mcpToolManifest: readonly McpToolManifestEntry[] | null = null;

/** Built lazily on first use; `inputSchema` is the JSON Schema of the parser that admits the call. */
function getMcpToolManifest(): readonly McpToolManifestEntry[] {
  if (!mcpToolManifest) {
    const { $schema: _outDialect, ...outputSchema } = z.toJSONSchema(McpToolOutputSchema, { io: "output" });
    mcpToolManifest = MCP_TOOL_DEFINITIONS.map((tool) => {
      const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(tool.args, { io: "input" });
      return {
        name: tool.name,
        title: tool.title,
        description: `${tool.description} ${describeMcpToolAccess(getMcpToolAccess(tool.restPath))}`,
        inputSchema,
        outputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      };
    });
  }
  return mcpToolManifest;
}

function jsonRpcResult(id: string | number | null, result: unknown, status = 200): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result }, { status, headers: NO_STORE_JSON_HEADERS });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
): Response {
  return jsonResponse(
    { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } },
    { status, headers: NO_STORE_JSON_HEADERS },
  );
}

function canUseEdgeCache(): boolean {
  return typeof caches !== "undefined" && typeof caches?.default?.match === "function";
}

function apiKeyRequiredToolResponse(): Response {
  return jsonResponse(
    {
      error: `This tool or resource requires a valid X-API-Key header. Use keyless tools (get_safety_grades, get_dependency_graph, get_dependency_scenarios) without a key, or get a supporter or partner key at ${SITE_ORIGIN}/api/.`,
      reason: "api_key_required",
      accessUrl: `${SITE_ORIGIN}/api/`,
    },
    { status: 401, noStore: true },
  );
}

/**
 * Single access authority for every MCP tool and resource backing path.
 * Site-only paths (such as *-coin internal projections) are always rejected.
 */
export function checkMcpRestPathAccess(
  apiKey: AuthenticatedApiKey | null | undefined,
  restPath: string,
  trustedAdmin: boolean,
): { response: Response; planDenied: boolean } | null {
  const access = getPublicApiAccess(restPath);
  if (access === "site-only") {
    return {
      response: jsonResponse({ error: "Not found", reason: "site_only_path" }, { status: 404, noStore: true }),
      planDenied: false,
    };
  }
  if (trustedAdmin) return null;
  const entitlementFailure = checkApiKeyEndpointEntitlement(apiKey, restPath);
  if (entitlementFailure) {
    return { response: entitlementFailure, planDenied: true };
  }
  if (access !== "exempt" && !apiKey) {
    return { response: apiKeyRequiredToolResponse(), planDenied: false };
  }
  return null;
}

async function runCachedRestTool(
  restPathWithQuery: string,
  execCtx: ExecutionContext | undefined,
  auth: { apiKey: AuthenticatedApiKey | null | undefined; trustedAdmin: boolean },
  invokeHandler: (url: URL) => Promise<Response>,
  options: { uncached?: boolean } = {},
): Promise<{ response: Response; planDenied: boolean }> {
  const syntheticUrl = new URL(restPathWithQuery, API_ORIGIN);
  // Single-authority defense-in-depth: re-check the resolved REST pathname before any edge-cache read.
  const accessFailure = checkMcpRestPathAccess(auth.apiKey, syntheticUrl.pathname, auth.trustedAdmin);
  if (accessFailure) {
    return accessFailure;
  }

  if (options.uncached === true) {
    const response = finalizeProducerClockResponse(await invokeHandler(syntheticUrl));
    return { response, planDenied: false };
  }

  const syntheticRequest = new Request(syntheticUrl.toString(), { method: "GET" });
  const useCache = canUseEdgeCache();
  const edgeCache = useCache ? createEdgeCacheContext(syntheticRequest, syntheticUrl) : null;

  if (edgeCache) {
    try {
      const cached = await readEdgeCache(edgeCache);
      if (cached) return { response: cached, planDenied: false };
    } catch {
      // Cache lookup failures never break tool execution.
    }
  }

  // Same producer-clock finalization as the REST dispatcher, on both return paths.
  const response = finalizeProducerClockResponse(await invokeHandler(syntheticUrl));
  if (!edgeCache) return { response, planDenied: false };

  // Same representation scoping as the REST dispatcher, so REST hits on an
  // MCP-written entry carry the identical scoped ETag.
  const cacheResponse = scopeResponseEtag(response, edgeCache.cacheKey.url, !edgeCache.skipCache, safetyScoreResponsePolicy(response));
  if (execCtx && cacheResponse.status === 200) {
    try {
      writeEdgeCache(edgeCache, cacheResponse, execCtx);
    } catch {
      // Best-effort cache write.
    }
  }

  return { response: cacheResponse, planDenied: false };
}

function extractTransportMeta(restResponse: Response): Record<string, unknown> {
  const transportMeta: Record<string, unknown> = {
    httpStatus: restResponse.status,
  };
  const headerMap: readonly [string, string][] = [
    ["X-Safety-Score-Status", "safetyScoreStatus"],
    ["X-Safety-Score-Generation", "safetyScoreGeneration"],
    ["X-Data-Updated-At", "dataUpdatedAt"],
    ["X-Data-Age", "dataAge"],
    ["X-Data-Freshness", "dataFreshness"],
    ["X-Data-Freshness-Budget", "dataFreshnessBudget"],
    ["X-Data-Freshness-Reason", "dataFreshnessReason"],
    ["Warning", "warning"],
  ];
  for (const [headerName, fieldName] of headerMap) {
    const val = restResponse.headers.get(headerName);
    if (val !== null) transportMeta[fieldName] = val;
  }
  return transportMeta;
}

function summarizeToolResult(payload: Record<string, unknown>, transport: Record<string, unknown>): string {
  const parts = [`HTTP ${transport.httpStatus}`];
  const identifiers = new Set<string>();
  function collectId(value: unknown) {
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    const id = row.id ?? row.stablecoinId ?? row.symbol;
    if (typeof id === "string") identifiers.add(id);
  }
  collectId(payload);
  collectId(payload.coin);
  for (const key of ["dataFreshness", "dataFreshnessReason", "dataAge", "safetyScoreStatus"]) {
    if (transport[key] != null) parts.push(`${key}=${transport[key]}`);
  }
  for (const [key, value] of Object.entries(payload)) {
    if (Array.isArray(value)) {
      parts.push(`${key}=${value.length}`);
      value.slice(0, 3).forEach(collectId);
    } else if ((key === "assets" || key === "coins" || key === "signals") && value && typeof value === "object") {
      const ids = Object.keys(value);
      parts.push(`${key}=${ids.length}`);
      ids.slice(0, 3).forEach((id) => identifiers.add(id));
    } else if (["status", "reason", "error", "total"].includes(key) && (typeof value === "string" || typeof value === "number")) {
      parts.push(`${key}=${value}`);
    }
  }
  if (identifiers.size) parts.push(`IDs: ${[...identifiers].slice(0, 3).join(", ")}`);
  return `${parts.join(" | ").slice(0, 420)}. Summary only. Full JSON follows and is available in structuredContent.`;
}

async function formatToolResponse(id: string | number | null, restResponse: Response): Promise<Response> {
  const rawText = await restResponse.text();
  let parsed: unknown = rawText;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // Non-JSON body stays as text.
  }

  const transportMeta = extractTransportMeta(restResponse);
  const structuredContent = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? { ...(parsed as Record<string, unknown>), _transport: transportMeta }
    : { data: parsed, _transport: transportMeta };

  return jsonRpcResult(id, {
    content: [
      { type: "text", text: summarizeToolResult(structuredContent, transportMeta) },
      // Legacy MCP clients only consume text blocks.
      { type: "text", text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
    _meta: transportMeta,
    isError: !restResponse.ok,
  });
}

function invalidToolArgsResponse(id: string | number | null, detail: string): Response {
  return jsonRpcResult(id, {
    content: [{ type: "text", text: JSON.stringify({ error: detail }) }],
    isError: true,
  });
}

function resolveMcpToolRestPath(toolName: string): string | null {
  return Object.prototype.hasOwnProperty.call(MCP_TOOL_REST_PATH, toolName)
    ? MCP_TOOL_REST_PATH[toolName]!
    : null;
}

function isMcpPathEntitled(
  apiKey: AuthenticatedApiKey | null | undefined,
  restPath: string | null,
  trustedAdmin = false,
): boolean {
  if (restPath === null) return true;
  if (trustedAdmin) return getPublicApiAccess(restPath) !== "site-only";
  return checkMcpRestPathAccess(apiKey, restPath, trustedAdmin) == null;
}

function isMcpToolEntitled(
  apiKey: AuthenticatedApiKey | null | undefined,
  toolName: string,
  trustedAdmin = false,
): boolean {
  const restPath = resolveMcpToolRestPath(toolName);
  if (!restPath) return false;
  return isMcpPathEntitled(apiKey, restPath, trustedAdmin);
}

function buildTapeEventsQueryPath(args: z.output<typeof TapeEventsToolArgsSchema>): string {
  const params = new URLSearchParams();
  if (args.event !== undefined) params.set("event", args.event);
  for (const val of args.type ?? []) params.append("type", val);
  for (const val of args.class ?? []) params.append("class", val);
  for (const val of args.coin ?? []) params.append("coin", val);
  if (args.pegCurrency !== undefined) params.set("pegCurrency", args.pegCurrency);
  if (args.chain !== undefined) params.set("chain", args.chain);
  if (args.severityFloor !== undefined) params.set("severityFloor", args.severityFloor);
  if (args.since !== undefined) params.set("since", String(args.since));
  if (args.until !== undefined) params.set("until", String(args.until));
  if (args.q !== undefined) params.set("q", args.q);
  params.set("limit", String(args.limit ?? 20));
  if (args.cursor !== undefined) params.set("cursor", args.cursor);
  const query = params.toString();
  return query ? `${API_PATHS.events()}?${query}` : API_PATHS.events();
}

async function executeToolCall(
  db: D1Database,
  execCtx: ExecutionContext | undefined,
  apiKey: AuthenticatedApiKey | null | undefined,
  trustedAdmin: boolean,
  id: string | number | null,
  toolName: string,
  rawArgs: unknown,
): Promise<Response> {
  const argsInput = rawArgs ?? {};
  const restPath = resolveMcpToolRestPath(toolName);
  if (restPath) {
    const accessFailure = checkMcpRestPathAccess(apiKey, restPath, trustedAdmin);
    if (accessFailure) {
      const formatted = await formatToolResponse(id, accessFailure.response);
      return accessFailure.planDenied ? markMcpPlanDeniedResponse(formatted) : formatted;
    }
  }

  const auth = { apiKey, trustedAdmin };
  const formatRestToolResult = async (result: { response: Response; planDenied: boolean }) => {
    const formatted = await formatToolResponse(id, result.response);
    return result.planDenied ? markMcpPlanDeniedResponse(formatted) : formatted;
  };

  switch (toolName) {
    case "get_safety_grades": {
      const parsed = SafetyGradesToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const result = await runCachedRestTool(API_PATHS.safetyGrades(), execCtx, auth, async () => {
        const { handleSafetyGrades } = await import("./safety-grades");
        return handleSafetyGrades(db);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectSafetyGradesResponse(result.response, parsed.data));
    }

    case "get_dependency_graph": {
      const parsed = DependencyGraphToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const result = await runCachedRestTool(API_PATHS.dependencyGraph(), execCtx, auth, async () => {
        const { handleDependencyGraph } = await import("./dependency-graph");
        return handleDependencyGraph(db);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectDependencyGraphResponse(result.response, parsed.data));
    }

    case "get_dependency_scenarios": {
      const parsed = DependencyScenariosToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const result = await runCachedRestTool(API_PATHS.dependencyScenarios(), execCtx, auth, async () => {
        const { handleDependencyScenarios } = await import("./dependency-scenarios");
        return handleDependencyScenarios(db);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectDependencyScenariosResponse(result.response, parsed.data));
    }

    case "resolve_stablecoin": {
      const parsed = ResolveToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.resolve({
        chain: parsed.data.chain,
        address: parsed.data.address,
        id: parsed.data.id,
        geckoId: parsed.data.geckoId,
        contracts: parsed.data.contracts?.length ? parsed.data.contracts.join(",") : undefined,
      });
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleResolve } = await import("./resolve");
        return handleResolve(url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectResolveResponse(result.response));
    }

    case "get_risk_check": {
      const parsed = RiskCheckToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.riskCheck({
        ids: parsed.data.ids,
        contracts: parsed.data.contracts,
      });
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleRiskCheck } = await import("./risk-check");
        return handleRiskCheck(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectRiskCheckResponse(result.response));
    }

    case "get_compliance": {
      const parsed = ComplianceToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      if (parsed.data.id) {
        if (Object.keys(parsed.data).some((key) => key !== "id")) {
          return invalidToolArgsResponse(id, "get_compliance id cannot be combined with list filters");
        }
        const coinId = parsed.data.id;
        const path = API_PATHS.complianceCoin(coinId);
        const result = await runCachedRestTool(path, execCtx, auth, async () => {
          const { handleComplianceCoin } = await import("./compliance");
          return handleComplianceCoin(coinId);
        });
        if (result.planDenied) return formatRestToolResult(result);
        return formatToolResponse(id, await projectComplianceResponse(result.response, { id: coinId }));
      }
      const query = API_PATHS.compliance({
        regime: parsed.data.regime,
        micaStatus: parsed.data.micaStatus,
        geniusStatus: parsed.data.geniusStatus,
        tokenType: parsed.data.tokenType,
        peg: parsed.data.peg,
        includePreLaunch: parsed.data.includePreLaunch,
      });
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleCompliance } = await import("./compliance");
        return handleCompliance(url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectComplianceResponse(result.response, parsed.data));
    }

    case "get_safety_report_card": {
      const parsed = SafetyReportCardToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const { stablecoin, ...optIns } = parsed.data;
      const query = `${API_PATHS.reportCardsV9Detail(stablecoin)}${
        Object.entries(optIns).filter(([, value]) => value !== undefined)
          .map(([name, value]) => `&${name}=${encodeURIComponent(value)}`).join("")}`;
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleReportCardsV9Detail } = await import("./report-cards-v9-projections");
        return handleReportCardsV9Detail(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectReportCardDetailResponse(result.response, stablecoin));
    }

    case "get_depeg_events": {
      const parsed = DepegEventsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.depegEvents({
        stablecoinId: parsed.data.stablecoin,
        active: parsed.data.active,
        limit: parsed.data.limit ?? 20,
        cursor: parsed.data.cursor,
        includePending: parsed.data.includePending,
      });
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleDepegEvents } = await import("./depeg-events");
        return handleDepegEvents(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectDepegEventsResponse(result.response));
    }

    case "get_stress_signals": {
      const parsed = StressSignalsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.stressSignals(
        parsed.data.stablecoin,
        parsed.data.stablecoin ? (parsed.data.days ?? 7) : undefined,
      );
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleStressSignals } = await import("./stress-signals");
        return handleStressSignals(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectStressSignalsResponse(result.response, parsed.data));
    }

    case "get_stablecoin_reserves": {
      const parsed = StablecoinReservesToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const coinId = parsed.data.stablecoin;
      const path = API_PATHS.stablecoinReserves(coinId);
      const result = await runCachedRestTool(path, execCtx, auth, async () => {
        const { handleStablecoinReserves } = await import("./stablecoin-reserves");
        return handleStablecoinReserves(db, coinId);
      });
      if (result.planDenied) return formatRestToolResult(result);
      if (result.response.status === 404) {
        // Apply curated-only fallback AFTER runCachedRestTool so it is never edge-cached.
        const fallback = buildCuratedReserveFallbackResponse(coinId);
        if (fallback) {
          return formatToolResponse(id, fallback);
        }
      }
      if (!result.response.ok) return formatRestToolResult(result);
      return formatToolResponse(id, await transformJsonResponse(result.response, (record) => {
        const urn = safeCoinUrn(coinId);
        return { body: { ...record, ...(urn ? { urn } : {}) } };
      }));
    }

    case "list_stablecoins": {
      const parsed = ListStablecoinsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const result = await runCachedRestTool(API_PATHS.stablecoins(), execCtx, auth, async () => {
        const { handleStablecoins } = await import("./cache-handlers");
        return handleStablecoins(db);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectListStablecoinsResponse(result.response, parsed.data));
    }

    case "get_stablecoin_summary": {
      const parsed = StablecoinSummaryToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const coinId = parsed.data.stablecoin;
      const result = await runCachedRestTool(API_PATHS.stablecoinSummary(coinId), execCtx, auth, async () => {
        const { handleStablecoinSummary } = await import("./stablecoin-summary");
        return handleStablecoinSummary(db, coinId);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await transformJsonResponse(result.response, (record) => {
        const urn = safeCoinUrn(coinId);
        return { body: { ...record, ...(urn ? { urn } : {}) } };
      }));
    }

    case "get_peg_summary": {
      const parsed = PegSummaryToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const result = await runCachedRestTool(API_PATHS.pegSummary(), execCtx, auth, async () => {
        const { handlePegSummary } = await import("./peg-summary");
        return handlePegSummary(db);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectPegSummaryResponse(result.response, parsed.data));
    }

    case "get_depeg_resolver": {
      const parsed = DepegResolverToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const result = await runCachedRestTool(API_PATHS.depegResolver(), execCtx, auth, async () => {
        const { handleDepegResolver } = await import("./depeg-resolver");
        return handleDepegResolver(db);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectDepegResolverResponse(result.response, parsed.data));
    }

    case "get_dex_liquidity": {
      const parsed = DexLiquidityToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const coinId = parsed.data.stablecoin;
      // Single-coin mode runs uncached so a 1-coin projection can never poison
      // the full-universe /api/dex-liquidity edge cache entry.
      const result = await runCachedRestTool(
        API_PATHS.dexLiquidity(),
        execCtx,
        auth,
        async () => {
          const { handleDexLiquidity } = await import("./dex-liquidity");
          return handleDexLiquidity(db, coinId);
        },
        { uncached: coinId !== undefined },
      );
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectDexLiquidityResponse(result.response, parsed.data));
    }

    case "get_redemption_backstops": {
      const parsed = RedemptionBackstopsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const coinId = parsed.data.stablecoin;
      // Single-coin mode runs uncached so a 1-coin projection can never poison
      // the full-universe /api/redemption-backstops edge cache entry.
      const result = await runCachedRestTool(
        API_PATHS.redemptionBackstops(),
        execCtx,
        auth,
        async () => {
          const { handleRedemptionBackstops } = await import("./redemption-backstops");
          return handleRedemptionBackstops(db, coinId);
        },
        { uncached: coinId !== undefined },
      );
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectRedemptionBackstopsResponse(result.response, parsed.data));
    }

    case "get_yield_rankings": {
      const parsed = YieldRankingsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      if (parsed.data.detailed === true && !parsed.data.stablecoin) {
        return invalidToolArgsResponse(id, "get_yield_rankings detailed=true requires stablecoin");
      }
      const query = parsed.data.detailed === true ? API_PATHS.yieldRankings() : API_PATHS.yieldRankingsSummary();
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleYieldRankings } = await import("./cache-handlers");
        return handleYieldRankings(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectYieldRankingsResponse(result.response, parsed.data));
    }

    case "get_yield_history": {
      const parsed = YieldHistoryToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.yieldHistory(
        parsed.data.stablecoin,
        parsed.data.days ?? 30,
        parsed.data.mode,
        parsed.data.sourceKey,
      );
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleYieldHistory } = await import("./yield-history");
        return handleYieldHistory(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await transformJsonResponse(result.response, (record) => {
        const urn = safeCoinUrn(parsed.data.stablecoin);
        return { body: { ...record, ...(urn ? { urn } : {}) } };
      }));
    }

    case "get_blacklist_events": {
      const parsed = BlacklistEventsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.blacklist({
        stablecoin: parsed.data.stablecoin,
        chainId: parsed.data.chainId,
        eventType: parsed.data.eventType,
        q: parsed.data.address,
        sortBy: parsed.data.sortBy,
        sortDirection: parsed.data.sortDirection,
        limit: parsed.data.limit ?? 20,
        cursor: parsed.data.cursor,
      });
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleBlacklist } = await import("./blacklist");
        return handleBlacklist(db, url);
      }));
    }

    case "get_mint_burn_flows": {
      const parsed = MintBurnFlowsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.mintBurnFlows({
        stablecoin: parsed.data.stablecoin,
        hours: parsed.data.hours ?? 24,
      });
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleMintBurnFlows } = await import("./mint-burn-flows");
        return handleMintBurnFlows(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectMintBurnFlowsResponse(result.response, parsed.data));
    }

    case "get_tape_events": {
      const parsed = TapeEventsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = buildTapeEventsQueryPath(parsed.data);
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleEvents } = await import("./events");
        return handleEvents(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectTapeEventsResponse(result.response));
    }

    case "get_stability_index": {
      const parsed = StabilityIndexToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      if (parsed.data.days !== undefined && parsed.data.detail !== true) {
        return invalidToolArgsResponse(id, "get_stability_index days requires detail=true");
      }
      const query = API_PATHS.stabilityIndex(
        parsed.data.detail === true,
        parsed.data.detail === true ? (parsed.data.days ?? 30) : undefined,
      );
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleStabilityIndex } = await import("./stability-index");
        return handleStabilityIndex(db, url);
      }));
    }

    case "get_chains": {
      const parsed = ChainsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = parsed.data.chain ? API_PATHS.chainsDetail(parsed.data.chain) : API_PATHS.chains();
      const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleChains } = await import("./chains");
        return handleChains(db, url);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectChainsResponse(result.response, parsed.data));
    }

    case "get_digests": {
      const parsed = DigestsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const mode = parsed.data.mode ?? (parsed.data.date ? "snapshot" : "latest");
      if (mode === "snapshot") {
        if (!parsed.data.date) {
          return invalidToolArgsResponse(id, "get_digests mode=snapshot requires date");
        }
        const query = API_PATHS.digestSnapshot(parsed.data.date);
        const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
          const { handleDigestSnapshot } = await import("./digest-snapshot");
          return handleDigestSnapshot(db, url);
        });
        if (result.planDenied) return formatRestToolResult(result);
        return formatToolResponse(id, await projectDigestsResponse(result.response, { mode, date: parsed.data.date }));
      }
      if (mode === "archive") {
        const query = parsed.data.cursor
          ? `${API_PATHS.digestArchive()}?history=all&cursor=${encodeURIComponent(parsed.data.cursor)}`
          : `${API_PATHS.digestArchive()}?history=all`;
        const result = await runCachedRestTool(query, execCtx, auth, async (url) => {
          const { handleDigestArchive } = await import("./digest-archive");
          return handleDigestArchive(db, url);
        });
        if (result.planDenied) return formatRestToolResult(result);
        return formatToolResponse(id, await projectDigestsResponse(result.response, {
          mode,
          limit: parsed.data.limit,
          offset: parsed.data.offset,
        }));
      }
      const result = await runCachedRestTool(API_PATHS.dailyDigest(), execCtx, auth, async () => {
        const { handleDailyDigest } = await import("./daily-digest");
        return handleDailyDigest(db);
      });
      if (result.planDenied) return formatRestToolResult(result);
      return formatToolResponse(id, await projectDigestsResponse(result.response, { mode }));
    }

    default:
      return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
  }
}

async function formatResourceReadResult(
  id: string | number | null,
  uri: string,
  restResponse: Response,
  planDenied: boolean,
): Promise<Response> {
  const rawText = await restResponse.text();
  const transportMeta = extractTransportMeta(restResponse);
  if (!restResponse.ok) {
    let errorBody: unknown = rawText;
    try {
      errorBody = JSON.parse(rawText);
    } catch {
      // Keep raw text when body is not JSON.
    }
    const code = restResponse.status === 404
      ? -32002
      : restResponse.status === 401 || restResponse.status === 403
        ? -32001
        : -32603;
    const message = typeof (errorBody as { error?: unknown })?.error === "string"
      ? (errorBody as { error: string }).error
      : `Resource read failed with HTTP ${restResponse.status}`;
    const rpcResponse = jsonRpcError(id, code, message, 200, {
      uri,
      ...(errorBody && typeof errorBody === "object" && !Array.isArray(errorBody) ? errorBody : { detail: errorBody }),
      _transport: transportMeta,
    });
    return planDenied ? markMcpPlanDeniedResponse(rpcResponse) : rpcResponse;
  }
  return jsonRpcResult(id, {
    contents: [{ uri, mimeType: "application/json", text: rawText }],
    _meta: transportMeta,
  });
}

async function executeResourceRead(
  db: D1Database,
  execCtx: ExecutionContext | undefined,
  apiKey: AuthenticatedApiKey | null | undefined,
  trustedAdmin: boolean,
  id: string | number | null,
  rawParams: unknown,
): Promise<Response> {
  const parsedParams = z.object({
    uri: z.string().trim().min(1),
    _meta: z.record(z.string(), z.unknown()).optional(),
  }).strict().safeParse(rawParams);
  if (!parsedParams.success) {
    return jsonRpcError(id, -32602, "Invalid params: expected { uri, _meta? }");
  }

  const uri = parsedParams.data.uri;
  const urn = parsePharosUrn(uri);
  if (!urn) {
    return jsonRpcError(id, -32602, `Invalid params: malformed Pharos URN (${uri})`);
  }

  const auth = { apiKey, trustedAdmin };

  if (urn.entityClass === "dataset" && urn.qualifier === undefined) {
    switch (urn.id) {
      case "safety-grades": {
        const res = await runCachedRestTool(API_PATHS.safetyGrades(), execCtx, auth, async () => {
          const { handleSafetyGrades } = await import("./safety-grades");
          return handleSafetyGrades(db);
        });
        return formatResourceReadResult(id, uri, res.response, res.planDenied);
      }
      case "dependency-graph": {
        const res = await runCachedRestTool(API_PATHS.dependencyGraph(), execCtx, auth, async () => {
          const { handleDependencyGraph } = await import("./dependency-graph");
          return handleDependencyGraph(db);
        });
        return formatResourceReadResult(id, uri, res.response, res.planDenied);
      }
      case "compliance-mica": {
        const res = await runCachedRestTool(API_PATHS.compliance({ regime: "mica" }), execCtx, auth, async (url) => {
          const { handleCompliance } = await import("./compliance");
          return handleCompliance(url);
        });
        return formatResourceReadResult(id, uri, res.response, res.planDenied);
      }
      case "compliance-genius-act": {
        const res = await runCachedRestTool(API_PATHS.compliance({ regime: "genius" }), execCtx, auth, async (url) => {
          const { handleCompliance } = await import("./compliance");
          return handleCompliance(url);
        });
        return formatResourceReadResult(id, uri, res.response, res.planDenied);
      }
      case "stablecoin-cemetery": {
        const res = await buildStablecoinCemeteryResourceResponse();
        return formatResourceReadResult(id, uri, res, false);
      }
      case "failure-scenarios": {
        const res = buildApprovedFailureScenariosResourceResponse();
        return formatResourceReadResult(id, uri, res, false);
      }
      default:
        return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
    }
  }

  if (urn.entityClass === "digest" && urn.qualifier === undefined) {
    if (urn.id === "latest") {
      const res = await runCachedRestTool(API_PATHS.dailyDigest(), execCtx, auth, async () => {
        const { handleDailyDigest } = await import("./daily-digest");
        return handleDailyDigest(db);
      });
      return formatResourceReadResult(id, uri, res.response, res.planDenied);
    }
    if (/^\d{4}-\d{2}-\d{2}(-weekly)?$/.test(urn.id)) {
      const res = await runCachedRestTool(API_PATHS.digestSnapshot(urn.id), execCtx, auth, async (url) => {
        const { handleDigestSnapshot } = await import("./digest-snapshot");
        return handleDigestSnapshot(db, url);
      });
      return formatResourceReadResult(id, uri, res.response, res.planDenied);
    }
    return jsonRpcError(id, -32602, `Invalid digest URN date: ${uri}`);
  }

  if (urn.entityClass === "coin" && urn.qualifier === undefined) {
    const coinId = urn.id;
    const res = await runCachedRestTool(API_PATHS.stablecoinSummary(coinId), execCtx, auth, async () => {
      const { handleStablecoinSummary } = await import("./stablecoin-summary");
      return handleStablecoinSummary(db, coinId);
    });
    return formatResourceReadResult(id, uri, res.response, res.planDenied);
  }

  if (urn.entityClass === "snapshot" && urn.qualifier !== undefined) {
    if (!SNAPSHOT_DATE_PATTERN.test(urn.id)) {
      return jsonRpcError(id, -32602, `Invalid snapshot date URN: ${uri}`);
    }
    const date = urn.id;
    const coinId = urn.qualifier;
    const res = await runCachedRestTool(API_PATHS.snapshotCoin(date, coinId), execCtx, auth, async () => {
      const { handleSnapshotCoin } = await import("./snapshot");
      return handleSnapshotCoin(db, date, coinId);
    });
    return formatResourceReadResult(id, uri, res.response, res.planDenied);
  }

  return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
}

export async function handleMcp(
  db: D1Database,
  request: Request,
  execCtx?: ExecutionContext,
  apiKey?: AuthenticatedApiKey | null,
  trustedAdmin = false,
): Promise<Response> {
  const rawBody = await readRequestTextBounded(request, MCP_MAX_BODY_BYTES, {
    bodyTooLargeMessage: "MCP request body exceeds 16 KiB limit",
    responseOptions: { noStore: true },
  });
  if (rawBody instanceof Response) return rawBody;

  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    return jsonRpcError(null, -32700, "Parse error: request body must be valid JSON", 400);
  }

  if (Array.isArray(decoded)) {
    return jsonRpcError(null, -32600, "Invalid Request: JSON-RPC batch arrays are not supported", 400);
  }

  const parsedRpc = JsonRpcRequestSchema.safeParse(decoded);
  if (!parsedRpc.success) {
    return jsonRpcError(null, -32600, "Invalid Request: expected JSON-RPC 2.0 object", 400);
  }

  const rpc = parsedRpc.data;
  const hasId = Object.prototype.hasOwnProperty.call(decoded as Record<string, unknown>, "id");

  // Reject header/body method mismatch when Mcp-Method is supplied.
  const headerMethod = request.headers.get("Mcp-Method")?.trim();
  if (headerMethod && headerMethod !== rpc.method) {
    return jsonRpcError(
      hasId ? (rpc.id ?? null) : null,
      -32600,
      `Invalid Request: Mcp-Method header (${headerMethod}) does not match JSON-RPC method (${rpc.method})`,
      400,
    );
  }

  // Validate MCP-Protocol-Version header on every request after initialize.
  if (rpc.method !== "initialize") {
    const headerVersion = request.headers.get("MCP-Protocol-Version")?.trim() || DEFAULT_ASSUMED_HEADER_VERSION;
    if (!ACCEPTED_HEADER_VERSION_SET.has(headerVersion)) {
      return jsonRpcError(
        hasId ? (rpc.id ?? null) : null,
        -32600,
        `Unsupported MCP-Protocol-Version: ${headerVersion}. Supported versions: ${ACCEPTED_MCP_HEADER_VERSIONS.join(", ")}`,
        400,
      );
    }
  }

  // Notifications have no id and receive 202 Accepted with an empty body.
  if (!hasId) {
    return new Response(null, { status: 202, headers: NO_STORE_JSON_HEADERS });
  }

  const requestId = rpc.id ?? null;

  switch (rpc.method) {
    case "initialize": {
      const requestedVersion =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as { protocolVersion?: unknown }).protocolVersion
          : undefined;
      const protocolVersion =
        typeof requestedVersion === "string" && SUPPORTED_VERSION_SET.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
      return jsonRpcResult(requestId, {
        protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: {
          name: "pharos",
          version: PUBLIC_API_CONTRACT_VERSION,
        },
        instructions: buildMcpInstructions(),
      });
    }

    case "ping":
      return jsonRpcResult(requestId, {});

    case "tools/list":
      return jsonRpcResult(requestId, {
        tools: getMcpToolManifest().filter((tool) => isMcpToolEntitled(apiKey, tool.name, trustedAdmin)),
      });

    case "resources/list":
      return jsonRpcResult(requestId, {
        resources: MCP_STATIC_RESOURCES
          .filter((resource) => isMcpPathEntitled(apiKey, resource.restPath, trustedAdmin))
          .map(({ restPath: _restPath, ...resource }) => resource),
      });

    case "resources/templates/list":
      return jsonRpcResult(requestId, {
        resourceTemplates: MCP_RESOURCE_TEMPLATES
          .filter((template) => isMcpPathEntitled(apiKey, template.restPath, trustedAdmin))
          .map(({ restPath: _restPath, ...template }) => template),
      });

    case "resources/read":
      try {
        return await executeResourceRead(db, execCtx, apiKey, trustedAdmin, requestId, rpc.params);
      } catch (error) {
        logWorkerEvent({
          scope: "api", level: "error", event: "mcp_resource_error", route: API_PATHS.mcp(),
          message: "MCP resource read failed", error,
        });
        return jsonRpcError(requestId, -32603, "Internal resource error");
      }

    case "tools/call": {
      const callParams = z.object({
        name: z.string().min(1),
        arguments: z.unknown().optional(),
      }).safeParse(rpc.params);
      if (!callParams.success) {
        return jsonRpcError(requestId, -32602, "Invalid params: expected { name, arguments? }");
      }
      try {
        return await executeToolCall(db, execCtx, apiKey, trustedAdmin, requestId, callParams.data.name, callParams.data.arguments);
      } catch (error) {
        logWorkerEvent({
          scope: "api", level: "error", event: "mcp_tool_error", route: API_PATHS.mcp(),
          message: "MCP tool execution failed", error,
        });
        return jsonRpcError(requestId, -32603, "Internal tool error");
      }
    }

    default:
      return jsonRpcError(requestId, -32601, `Method not found: ${rpc.method}`);
  }
}
