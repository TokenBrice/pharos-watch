import { type PublicApiEndpointKey } from "@shared/lib/api-endpoints/definitions";
import { DYNAMIC_API_PATHS } from "@shared/lib/api-endpoints/paths";
import { STABLECOIN_HISTORY_QUERY_CONTRACTS } from "@shared/lib/api-query-history";
import { MINT_BURN_FLOWS_HOURS_QUERY, NON_USD_SHARE_MIN_DAYS, NON_USD_SHARE_MAX_DAYS, RESOLVE_MAX_CONTRACTS, RISK_CHECK_MAX_ASSETS, SNAPSHOT_INDEX_LIMIT_QUERY, YIELD_SUMMARY_QUERY } from "@shared/lib/api-endpoints/queries";
import { GENIUS_AUTHORIZATION_STATUS_VALUES, MICA_STATUS_VALUES, MICA_TOKEN_TYPE_VALUES } from "@shared/types/compliance-vocabulary";
import { BLACKLIST_STABLECOINS } from "@shared/types/blacklist";
import { PEG_COVERAGE_COMPOSITE_MIN } from "@shared/lib/chains/health";
import { definePublicArtifact, type PublicArtifactInput } from "./public-api-artifact-catalog-builders";
import type { PublicApiResponseSchemaName } from "./public-api-response-schemas";

export { OPENAPI_JSON_VALUE_ENDPOINT_KEYS } from "./public-api-artifact-catalog-builders";

export type QueryParamType = "string" | "integer" | "number" | "boolean";

export type PublicApiHeaderProfile =
  | "freshness"
  | "cache-only"
  | "immutable-snapshot"
  | "dependency-scenarios"
  | "safety-score-v9"
  | "risk-check";

export interface PublicApiArtifactParameter {
  name: string;
  in: "path" | "query";
  required?: boolean;
  schema: { type: QueryParamType; enum?: string[]; minimum?: number; maximum?: number; minLength?: number; maxLength?: number };
  description: string;
  example?: string | number | boolean;
}

export interface PublicApiArtifactEndpoint {
  operationId: string;
  referenceOrder: number;
  key: PublicApiEndpointKey;
  path: string;
  summary: string;
  description: string;
  tags: readonly string[];
  deprecated?: true;
  security?: "apiKey" | "none";
  /** Keyless route that the Worker throttles per client; documents its 429 response. */
  anonymousThrottle?: true;
  /** Response header profile emitted by the Worker handler; defaults to `"freshness"`. */
  headerProfile?: PublicApiHeaderProfile;
  responseSchema?: PublicApiResponseSchemaName;
  /**
   * Extra 200-response contracts for endpoints whose query parameters select a
   * different body shape. Emitted as `oneOf` alongside `responseSchema` so a
   * spec-validating client accepts every documented variant.
   */
  additionalResponseSchemas?: readonly PublicApiResponseSchemaName[];
  parameters?: readonly PublicApiArtifactParameter[];
  postman?: PostmanRequestConfig | readonly PostmanRequestConfig[];
}

export interface PostmanRequestConfig {
  folder: PostmanFolderName;
  order?: number;
  name?: string;
  path?: string;
  description?: string;
  query?: Record<string, string>;
  noAuth?: boolean;
}

interface PostmanStaticRequest {
  name: string;
  path: string;
  description: string;
  noAuth: true;
  base: "site";
}

export type PostmanFolderName =
  | "Getting started"
  | "Risk and market structure"
  | "Flows, blacklist, yield, and chains"
  | "Status"
  | "Historical data"
  | "Static datasets";

export const PUBLIC_API_ARTIFACT_TAGS = [
  "Health",
  "Stablecoins",
  "Peg Monitoring",
  "Liquidity",
  "Risk",
  "Compliance",
  "Blacklist",
  "Flows",
  "Yield",
  "Chains",
  "Market Structure",
  "History",
  "Digest",
  "Status",
  "Reserves",
] as const;

export const POSTMAN_FOLDERS: readonly { name: PostmanFolderName; description: string }[] = [
  {
    name: "Getting started",
    description: "Basic canaries and high-level market reads.",
  },
  {
    name: "Risk and market structure",
    description: "Stablecoin risk, peg, liquidity, flow, and dependency data.",
  },
  {
    name: "Flows, blacklist, yield, and chains",
    description: "Operational and market-structure surfaces beyond price and peg data.",
  },
  {
    name: "Status",
    description: "Public operational status surfaces.",
  },
  {
    name: "Historical data",
    description: "Per-asset and archive endpoints that should be polled less frequently.",
  },
  {
    name: "Static datasets",
    description: "Website-hosted public datasets. These do not require a Pharos API key.",
  },
] as const;

export const STABLECOIN_ID_PARAM = {
  name: "stablecoinId",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "Canonical Pharos stablecoin ID, for example `usdt-tether` or `usdc-circle`.",
  example: "usdc-circle",
} as const satisfies PublicApiArtifactParameter;

export const STABLECOIN_QUERY_PARAM = {
  name: "stablecoin",
  in: "query",
  schema: { type: "string" },
  description: "Optional canonical Pharos stablecoin ID filter.",
  example: "usdc-circle",
} as const satisfies PublicApiArtifactParameter;
export const CHAIN_QUERY_PARAM = {
  name: "chain",
  in: "query",
  schema: { type: "string" },
  description: "Optional canonical Pharos chain ID for full per-chain coin detail rows.",
  example: "ethereum",
} as const satisfies PublicApiArtifactParameter;


export const REQUIRED_STABLECOIN_QUERY_PARAM = {
  name: "stablecoin",
  in: "query",
  required: true,
  schema: { type: "string" },
  description: "Required canonical Pharos stablecoin ID.",
  example: "usdc-circle",
} as const satisfies PublicApiArtifactParameter;

export const BLACKLIST_STABLECOIN_SYMBOL_QUERY_PARAM = {
  name: "stablecoin",
  in: "query",
  schema: { type: "string", enum: [...BLACKLIST_STABLECOINS] },
  description: "Optional uppercase blacklist-tracker stablecoin symbol filter, for example `USDT` or `USDC`.",
  example: "USDC",
} as const satisfies PublicApiArtifactParameter;

export const DAYS_PARAM = {
  name: "days",
  in: "query",
  schema: { type: "integer", minimum: 1 },
  description: "Historical lookback window in days. Endpoint-specific bounds may apply.",
} as const satisfies PublicApiArtifactParameter;

export const DEX_LIQUIDITY_HISTORY_DAYS_PARAM = {
  name: "days",
  in: "query",
  schema: {
    type: "integer",
    minimum: STABLECOIN_HISTORY_QUERY_CONTRACTS.dexLiquidity.minDays,
    maximum: STABLECOIN_HISTORY_QUERY_CONTRACTS.dexLiquidity.maxDays,
  },
  description: `Historical lookback window in days. Defaults to ${STABLECOIN_HISTORY_QUERY_CONTRACTS.dexLiquidity.defaultDays}.`,
} as const satisfies PublicApiArtifactParameter;

export const SUPPLY_HISTORY_DAYS_PARAM = {
  name: "days",
  in: "query",
  schema: {
    type: "integer",
    minimum: STABLECOIN_HISTORY_QUERY_CONTRACTS.supply.minDays,
    maximum: STABLECOIN_HISTORY_QUERY_CONTRACTS.supply.maxDays,
  },
  description: `Historical lookback window in days. Defaults to ${STABLECOIN_HISTORY_QUERY_CONTRACTS.supply.defaultDays} when range is absent. Mutually exclusive with range=all.`,
} as const satisfies PublicApiArtifactParameter;

export const SUPPLY_HISTORY_RANGE_PARAM = {
  name: "range",
  in: "query",
  schema: { type: "string", enum: ["all"] },
  description: "Return every retained daily row for the admitted stablecoin, under the completed-snapshot fence, without a sliding day cutoff. Omit days when using range=all; empty or other range values are rejected.",
} as const satisfies PublicApiArtifactParameter;

export const NON_USD_SHARE_DAYS_PARAM = {
  name: "days",
  in: "query",
  schema: { type: "integer", minimum: NON_USD_SHARE_MIN_DAYS, maximum: NON_USD_SHARE_MAX_DAYS },
  description: `Historical lookback window in days. Omit days to use ${NON_USD_SHARE_MAX_DAYS}; supplied values must be integers from ${NON_USD_SHARE_MIN_DAYS} to ${NON_USD_SHARE_MAX_DAYS}.`,
} as const satisfies PublicApiArtifactParameter;

export const SAFETY_SCORE_HISTORY_DAYS_PARAM = {
  name: "days",
  in: "query",
  schema: {
    type: "integer",
    minimum: STABLECOIN_HISTORY_QUERY_CONTRACTS.safetyScore.minDays,
    maximum: STABLECOIN_HISTORY_QUERY_CONTRACTS.safetyScore.maxDays,
  },
  description: `Historical lookback window in days. Defaults to ${STABLECOIN_HISTORY_QUERY_CONTRACTS.safetyScore.defaultDays}.`,
} as const satisfies PublicApiArtifactParameter;

const YIELD_HISTORY_DAYS_PARAM = {
  name: "days",
  in: "query",
  schema: {
    type: "integer",
    minimum: STABLECOIN_HISTORY_QUERY_CONTRACTS.yield.minDays,
    maximum: STABLECOIN_HISTORY_QUERY_CONTRACTS.yield.maxDays,
  },
  description: `Historical lookback window in days. Defaults to ${STABLECOIN_HISTORY_QUERY_CONTRACTS.yield.defaultDays}.`,
} as const satisfies PublicApiArtifactParameter;

export const YIELD_HISTORY_MODE_PARAM = {
  name: "mode",
  in: "query",
  schema: { type: "string", enum: ["best", "source"] },
  description: "History mode. `best` returns historically selected best-source rows; `source` requires `sourceKey`.",
} as const satisfies PublicApiArtifactParameter;

export const HOURS_PARAM = {
  name: "hours",
  in: "query",
  schema: { type: "integer", minimum: MINT_BURN_FLOWS_HOURS_QUERY.min, maximum: MINT_BURN_FLOWS_HOURS_QUERY.max },
  description: `Historical lookback window in hours. Defaults to ${MINT_BURN_FLOWS_HOURS_QUERY.default}.`,
} as const satisfies PublicApiArtifactParameter;

export const LIMIT_PARAM = {
  name: "limit",
  in: "query",
  schema: { type: "integer", minimum: 1 },
  description: "Maximum number of records to return.",
} as const satisfies PublicApiArtifactParameter;

const OFFSET_QUERY_PARAM = {
  name: "offset",
  in: "query",
  schema: { type: "integer", minimum: 0 },
  description: "Pagination offset. Defaults to 0.",
} as const satisfies PublicApiArtifactParameter;

const INCLUDE_TOTAL_QUERY_PARAM = {
  name: "includeTotal",
  in: "query",
  schema: { type: "boolean" },
  description: "When false, skips the exact total count.",
} as const satisfies PublicApiArtifactParameter;

const CURSOR_QUERY_PARAM = {
  name: "cursor",
  in: "query",
  schema: { type: "string" },
  description: "Opaque keyset cursor returned as nextCursor.",
} as const satisfies PublicApiArtifactParameter;

const DATE_PATH_PARAM = {
  name: "date",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "ISO 8601 date (YYYY-MM-DD) matching a row in the snapshot index.",
} as const satisfies PublicApiArtifactParameter;

const PUBLIC_API_ARTIFACT_INPUTS = {
  "health": {
    referenceOrder: 25,
    summary: "Health check",
    description: "No-key availability canary for the public API host; it is not the operator status dashboard. Since 2026-09-27 dedicated asset-scoped circuit outages no longer count as source-wide degradation; the shared `protocol-redeem` circuit remains source-wide. Yield cache verdicts carry nullable `generationId` / `publishedAt` from the served-generation sentinel; `cache-quality-degraded: yield-data:safety-snapshot-coverage` fires only below 0.75 coverage, held safety is `yield-safety-publish-time-fallback:safety-snapshot-held` inside both 24h clocks and `yield-safety-unrated-serving:safety-snapshot-held` beyond them, and unreadable or mismatched publication health fails closed as `yield-safety-availability-unknown`. Adds `headline`/`components`. A component fed by evidence whose read failed carries an optional `held` object and, with a previous publication, keeps its last confirmed state; `status` still floors on the failed read.",
    tags: ["Health"],
    headerProfile: "cache-only",
    responseSchema: "HealthResponse",
    postman: {
      noAuth: true,
    },
  },
  "stablecoins": {
    referenceOrder: 1,
    summary: "List stablecoins",
    description: "Current stablecoin list with supply, price, same-observation current peg deviation/trust, chain distribution, FX context, and freshness headers. `_meta` publishes the generation, assessment time and effective fresh/degraded budgets; cache TTL and SWR are bounded by the remaining fresh runway. Optional `peggedAssets[].currentPeg` contains `currentDeviationBps`, `pegReference`, `pegReferenceUnavailable`, `currentPriceUnavailable`, `primaryTrust`, and nullable `dexPriceCheck`, derived with peg-summary from the same admitted observation as that row's `price`. Agreement and provenance reuse that row's existing `consensusSources`, `agreeSources`, `priceSource`, `priceConfidence`, `priceObservedAt`, `priceObservedAtMode`, `priceUpdatedAt`, and `priceSyncedAt`; consumers need no second payload or duplicate identity. `dexPriceCheck` retains the existing DEX cross-check shape and is null when its evidence is unavailable. Optional nullable `dexPriceCheckExpiresAt` is an exclusive Unix-second expiry: the older DEX publication/aggregate-observation clock plus the existing DEX UI evidence budget. Readers suppress the DEX check at or after expiry, or when an older block lacks this clock, while keeping price and deviation. Deviation is null for missing/rejected live prices, unavailable authoritative references, NAV tokens and nominal references; nominal par is never an observed market quote. Explicit null stays unavailable, not zero or a fallback to another generation. The block is additive and optional: when absent on an old Worker/cached row, readers fall back to the existing peg-summary behavior. Worker and Pages may deploy in either order; the same-row guarantee starts when a reader receives the block, while old readers ignore it. Peg-summary retains its existing current fields and historical analytics. Since 2026-09-28, `StablecoinListResponse.peggedAssets[].chainCirculating` preserves unobserved `current`, `circulatingPrevDay`, `circulatingPrevWeek`, and `circulatingPrevMonth` values as `null` instead of the legacy projected `0`; omitted historical keys also mean unavailable. Explicit observed zero remains `0`. Consumers must not interpret unavailable chain observations as redemptions, mints, or a complete distribution denominator. Also since 2026-09-28 (pricing v6.38), nominal par routes carry par in `nominalPriceReference` (`{ price, source: \"protocol-par\", mode: \"nominal_reference\" }`) instead of a high-confidence `protocol-redeem` price stamped with the sync clock; non-USD par adds optional `fxReferenceType` (`fresh` or `static`) and `fxObservedAt` (the FX reference's own source time, `null` when unknown). A fresh market quote that depeg detection rates authoritative stays the published `price`; otherwise `price` is par with `priceSource` `protocol-par`, `priceObservedAtMode` `nominal_reference`, and `priceConfidence`, `priceObservedAt` and `priceUpdatedAt` `null`. Such a price is a nominal reference, not an observation. A price derived from a tracked parent quote may carry optional `priceDerivation` (`inheritedFrom`, the parent's source/confidence/clock and replay safety, `navMethod` for a successful live vault read, or `cachedVaultRate` with its original `rateObservedAt`). It is attribution only: `priceSource` and `priceConfidence` remain the trust fields, and the field is absent for direct quotes. Each row also carries `listingClass` (`core-stablecoin`, `stablecoin-variant`, `tokenized-fund`, `review-hold`, `excluded`, or `null` for untracked DefiLlama rows) under Listing Policy 2.0; reclassifications propagate to `/api/stablecoins` on the next `sync-stablecoins` tick (<= 15 min).",
    tags: ["Stablecoins"],
    responseSchema: "StablecoinListResponse",
    postman: {
      name: "Stablecoins list",
    },
  },
  "stablecoin-detail": {
    referenceOrder: 2,
    responseSchema: "StablecoinDetailResponse",
    summary: "Stablecoin detail",
    description: "Full current/historical per-coin analytics dossier for a canonical Pharos stablecoin ID. Nominal references follow the [pricing v6.38 contract](https://pharos.watch/api/reference/#get-api-stablecoins); optional `priceDerivation` accompanies only an overlaid canonical quote. `tokensSource` names the series in `tokens[]`, which can measure a different quantity from `currentCirculatingUSD`; use `GET /api/supply-history` for the supply Pharos accepted each day.",
    tags: ["Stablecoins"],
    parameters: [STABLECOIN_ID_PARAM],
  },
  "stablecoin-summary": {
    referenceOrder: 3,
    responseSchema: "StablecoinSummaryResponse",
    summary: "Stablecoin summary",
    description: "Lightweight per-coin price and aggregate supply snapshot. Nominal references follow the [pricing v6.38 contract](https://pharos.watch/api/reference/#get-api-stablecoins); optional `priceDerivation` accompanies only an observed price. Includes `listingClass` (`ListingClass | null`, `null` for untracked rows) under Listing Policy 2.0.",
    tags: ["Stablecoins"],
    parameters: [STABLECOIN_ID_PARAM],
  },
  "stablecoin-reserves": {
    referenceOrder: 6,
    summary: "Stablecoin reserves",
    description: "Live or fallback reserve composition and reviewed provenance for live-reserve-enabled assets. Since 2026-09-27 the freshness verdict carries its policy values: `sync.freshness` publishes the assessment clock (`assessedAt`), judged generation (`fetchedAt`, `attemptId`), fetch age against the route's fetch budget, and, for verified source timestamps, source age against the effective source budget with the cap that set it; `provenance.scoringRejectionReasons` lists the admission gates behind `scoringEligible`. Both are additive optional fields, and unjudged or legacy values are `null`. Also since 2026-09-27, supply-comparing reserve snapshots publish `metadata.liabilityScope` (reviewed included/excluded chains with reasons), `supplyCoverageComplete`, `reserveObservedAt`, `supplyObservedAt`, and `ratioSkewSec`, and `metadata.collateralizationRatio` is omitted with `metadata.ratioUnavailableReason` when liability coverage or reserve/supply time identity is not established. USD1 now publishes `collateralizationRatio` over its reviewed issuer-native perimeter; the former USD1 `fundBackingTotalRatio` and `details.fundScope` fields are removed.",
    tags: ["Stablecoins", "Reserves"],
    responseSchema: "StablecoinReservesResponse",
    parameters: [STABLECOIN_ID_PARAM],
    postman: {
      path: DYNAMIC_API_PATHS.stablecoinReserves.template.replace(":id", "{{reserveStablecoinId}}"),
    },
  },
  "stablecoin-charts": {
    referenceOrder: 7,
    summary: "Stablecoin charts",
    description: "Historical total supply chart data with per-point `aggregateUniverse` (`legacy-provider-all-stablecoins-v1`, `core-stablecoins-v1`, or `core-stablecoins-v2`).",
    tags: ["Stablecoins", "History"],
    responseSchema: "StablecoinChartResponse",
  },
  "peg-summary": {
    referenceOrder: 13,
    summary: "Peg summary",
    description: "Per-coin peg scores, reference evidence, coverage-aware recent metrics, and aggregate peg-monitoring summary. Optional `?stablecoin=<id>` projects the matching coin row (plus same-currency FX peer rows needed for non-USD NAV quote matching, with `summary: null`; unknown IDs return 404) while preserving producer freshness headers. Since v6.31, `unknownCoverageSeconds` excludes merged blind spans from occupancy/penalties; wholly blind `pegPct`/`recent90d.pegPct` stay null. Recent `observedDays` excludes blind spans (`coverageLimited`). `currentDeviationBps`/`pegReference` ignore the $1M floor. `coinsAtPeg` uses raw canonical thresholds; row deviations stay rounded. Optional nullable `observationStartedAt`: earliest observed history, without PegScore age/audit/four-year clamps. Optional nullable `price`: the live quote behind `currentDeviationBps` and its provenance, null when that observation is unavailable. Each coin row carries `listingClass` under Listing Policy 2.0.",
    tags: ["Peg Monitoring"],
    responseSchema: "PegSummaryResponse",
    parameters: [STABLECOIN_QUERY_PARAM],
  },
  "depeg-events": {
    referenceOrder: 10,
    summary: "Depeg incidents",
    description: "Historical and active depeg incidents with constituent threshold-crossing counts, filterable by asset, state, and review verdict. `total` counts every pageable row under the same filters, including reviewed disputed/false_positive provenance rows; separate event statistics exclude reviewed disputes. `total`/optional `totalExact` replace `counts`; sum `constituentEventCount` across pages for threshold-crossing totals, excluding reviewed disputes. Audit verdicts (2026-09-28): confirmed/repaired/false_positive/disputed/no_data/null; unknowns rejected. v6.31 optional `priceCoverage`: off-peg `intervals` and `atParIntervals` ([startSec,endSec][]), nullable-second `lastTrustedObservationAt`/`gapStartedAt`, three-state `lastObservationKind`. Unrecorded spans are unknown. Open legacy null/absent coverage is unknown; closed legacy/replay durations are retained.",
    tags: ["Peg Monitoring"],
    responseSchema: "DepegEventsResponse",
    parameters: [
      STABLECOIN_QUERY_PARAM,
      LIMIT_PARAM,
      {
        name: "offset",
        in: "query",
        schema: { type: "integer", minimum: 0 },
        description: "Pagination offset.",
      },
      CURSOR_QUERY_PARAM,
      {
        name: "active",
        in: "query",
        schema: { type: "boolean" },
        description: "When true, returns active depeg events only.",
      },
      INCLUDE_TOTAL_QUERY_PARAM,
      {
        name: "ledgerGeneration",
        in: "query",
        schema: { type: "string" },
        description: "For an unfiltered 1000-row page with exact total, request latest without a cursor, then pin the returned lowercase SHA-256 ledgerProof generation with each successor cursor. The source attests a half-open coverage window.",
      },
      {
        name: "includePending",
        in: "query",
        schema: { type: "boolean" },
        description: "When true, includes pending incidents awaiting confirmation.",
      },
    ],
    postman: {
      query: { stablecoin: "{{stablecoinId}}", limit: "{{limit}}", offset: "0" },
    },
  },
  "events": {
    referenceOrder: 0,
    summary: "Tape events",
    description: "Materialized chronological feed of typed events (depeg, freeze, score) backed by the tape_events table. Supports filtering by type, coin, severity floor, and time window, plus keyset pagination; cursor pagination is preferred for long result sets. `droppedRows` is the number of queried database rows rejected because they did not match the response schema; a non-zero value means the returned event set is incomplete, while `total` still counts those queried rows.",
    tags: ["Risk"],
    responseSchema: "TapeEventsResponse",
    parameters: [
      {
        name: "event",
        in: "query",
        schema: { type: "string", minLength: 1, maxLength: 200 },
        description: "Exact permalink event ID, independent of list filters. Returns one event with the normal response schema, or 404 with no event body. Retracted freeze claims return reason freeze-claim-retracted; retracted large mint/burn claims return flow-claim-retracted.",
      },
      {
        name: "type",
        in: "query",
        schema: { type: "string" },
        description: "Repeatable: exact event slug (e.g. depeg.opened) or prefix wildcard (depeg.*).",
      },
      {
        name: "class",
        in: "query",
        schema: { type: "string" },
        description: "Shortcut for type=<class>.* (e.g. class=depeg).",
      },
      {
        name: "coin",
        in: "query",
        schema: { type: "string" },
        description: "Repeatable canonical stablecoin id filter.",
      },
      {
        name: "pegCurrency",
        in: "query",
        schema: { type: "string" },
        description: "Filter to events for a specific peg currency.",
      },
      {
        name: "chain",
        in: "query",
        schema: { type: "string" },
        description: "Filter to events on a specific chain.",
      },
      {
        name: "q",
        in: "query",
        schema: { type: "string" },
        description: "Case-insensitive free-text search filter (trimmed and lowercased).",
      },
      {
        name: "severityFloor",
        in: "query",
        schema: { type: "string", enum: ["info", "notice", "warning", "severe", "critical"] },
        description: "Drop events below this severity.",
      },
      {
        name: "since",
        in: "query",
        schema: { type: "integer" },
        description: "Lower bound on ts (epoch ms, inclusive).",
      },
      {
        name: "until",
        in: "query",
        schema: { type: "integer" },
        description: "Upper bound on ts (epoch ms, inclusive).",
      },
      CURSOR_QUERY_PARAM,
      {
        name: "limit",
        in: "query",
        schema: { type: "integer", minimum: 1, maximum: 500 },
        description: "Default 50, max 500.",
      },
      {
        name: "includeTotal",
        in: "query",
        schema: { type: "boolean" },
        description: "When true, computes the exact total count.",
      },
    ],
    postman: {
      query: { limit: "50" },
    },
  },
  "usds-status": {
    referenceOrder: 14,
    summary: "USDS freeze status",
    description: "Sky/USDS protocol status, including whether the freeze module is currently active.",
    tags: ["Risk"],
    responseSchema: "UsdsStatusResponse",
  },
  "dex-liquidity": {
    referenceOrder: 16,
    summary: "DEX liquidity",
    description: "DEX liquidity scores, top pools, chain/protocol breakdowns, and quality metadata. Volume, activity and NR follow the [liquidity v6.9 volume contract](https://pharos.watch/docs/dex-liquidity/#measured-volume-availability). Empty datasets retain the confirmed producer output clock; absent authority publishes unavailable freshness, never request time.",
    tags: ["Liquidity"],
    responseSchema: "DexLiquidityResponse",
  },
  "dex-liquidity-history": {
    referenceOrder: 17,
    summary: "DEX liquidity history",
    description: "Bounded historical liquidity-score data for a stablecoin. `volume24h` and `score` follow the [liquidity v6.9 volume contract](https://pharos.watch/docs/dex-liquidity/#measured-volume-availability).",
    tags: ["Liquidity", "History"],
    responseSchema: "DexLiquidityHistoryResponse",
    parameters: [REQUIRED_STABLECOIN_QUERY_PARAM, DEX_LIQUIDITY_HISTORY_DAYS_PARAM],
    postman: {
      folder: "Historical data",
      order: 1,
      query: { stablecoin: "{{stablecoinId}}", days: "{{days}}" },
    },
  },
  "report-cards-v9": {
    referenceOrder: 29,
    summary: "Safety Score V9 report cards",
    description: "Canonical API schema-9 Safety Score report cards from the accepted internal schema-8 publication. Public cards carry resolved witness text without card-local witness tables. Rated partial cards retain excluded-pillar diagnostics; pipeline-gap is a null score and null grade, distinct from NR. See [Safety Score availability](https://pharos.watch/api/reference/#safety-score-availability).",
    tags: ["Risk"],
    headerProfile: "safety-score-v9",
    responseSchema: "ReportCardsV9Response",
    parameters: [{
      name: "freshness", in: "query", schema: { type: "string", enum: ["operands"] },
      description: "Opt into compact pillarFreshness operands: dexMaxAgeSec and a dexObservedAtSec array aligned with cards. Assessment time is asOfSec and generation is source.sourceGenerations.dex. Omitted or unrecognized values preserve the historical categorical-only wire. Older accepted publications omit operands.",
    }, {
      name: "reserveAdmission", in: "query", schema: { type: "string", enum: ["diagnostics"] },
      description: "Opt into reserveCompositionAdmission on cards whose accepted publication records a local missing-composition diagnostic.",
    }],
  },
  "report-cards-v9-detail": {
    referenceOrder: 29.5,
    summary: "Safety Score V9 report card detail",
    description: "Projection-1 detail for one canonical stablecoin from the accepted V9 publication: the selected full resolved card, compact neighborhood cards for its incident and dependent-input dependency closure and common-mode groups, the matching dependency edges, and the original foreign-gap context. Envelope identity, completeness and publicationHealth match `/api/report-cards/v9`. Exactly one `stablecoin` is required (400 otherwise); unknown IDs return 404, and a tracked coin absent from the accepted publication returns 503 `v9-coin-not-in-accepted-publication`. See [Safety Score availability](https://pharos.watch/api/reference/#safety-score-availability).",
    tags: ["Risk"],
    headerProfile: "safety-score-v9",
    responseSchema: "ReportCardsV9DetailResponse",
    parameters: [{ ...REQUIRED_STABLECOIN_QUERY_PARAM, example: "usdt-tether" }, {
      name: "freshness", in: "query", schema: { type: "string", enum: ["operands"] },
      description: "Opt into pillarFreshness operands for the selected card: dexMaxAgeSec and a one-element dexObservedAtSec array. Omitted or unrecognized values preserve the categorical-only wire.",
    }, {
      name: "payout", in: "query", schema: { type: "string", enum: ["assets"] },
      description: "Opt into payoutAssets and costEvidence on the accepted primary Exit capacity. Omitted or unrecognized values return the original strict card breakdown.",
    }, {
      name: "reserveAdmission", in: "query", schema: { type: "string", enum: ["diagnostics"] },
      description: "Opt into reserveCompositionAdmission when the selected card records a local missing-composition diagnostic.",
    }],
    postman: { query: { stablecoin: "{{stablecoinId}}" } },
  },
  "safety-grades": {
    referenceOrder: 30,
    summary: "Safety Score grades (no key)",
    description:
      "Free schema-1, no-key projection of the accepted V9 publication: nullable score/grade, ratingStatus, optional notRatedReason (present only on not-rated rows, such as `tokenized-fund-not-graded`), and compact partialEvidence per tracked stablecoin, plus methodology version and publication status. Each grade row also carries `listingClass` under Listing Policy 2.0, distinguishing `core-stablecoin`, `stablecoin-variant`, `tokenized-fund`, and `review-hold` even during `pipeline-gap`. Pipeline-gap never means NR. Use the published `grade` even when `score` falls in another band. For example, a B asset scoring 59 retains B on the first C reading (with `gradeHold` naming the raw C band) and changes to C on a second consecutive C reading, releasing the hold. See [Safety Score availability](https://pharos.watch/api/reference/#safety-score-availability).",
    tags: ["Risk"],
    headerProfile: "safety-score-v9",
    responseSchema: "SafetyGradesResponse",
    postman: {
      noAuth: true,
    },
  },
  "dependency-graph-v1": {
    referenceOrder: 31,
    summary: "Dependency graph (no key)",
    description:
      "Free schema-2 projection of the accepted V9 publication: publication-bound node supply, nullable grades, ratingStatus, compact partialEvidence, role summaries and coverage counts, with the published dependency edges unchanged. Each node carries `listingClass` under Listing Policy 2.0. Held snapshots return no-store and X-Safety-Score-Status: held. See [Safety Score availability](https://pharos.watch/api/reference/#safety-score-availability).",
    tags: ["Risk"],
    headerProfile: "safety-score-v9",
    responseSchema: "DependencyGraphResponse",
    postman: { noAuth: true },
  },
  "dependency-scenarios": {
    referenceOrder: 32,
    summary: "Modeled dependency scenarios (no key)",
    description:
      "Offline schema-2 production-evaluator scenarios from a V9 publication, refreshed daily. Published and modeled rows preserve ratingStatus, compact partialEvidence, nullable grades and null deltas for unavailable scores. Returns a nullable artifact and generation-bound freshness: current, earlier-generation within two days, stale beyond budget, or unavailable. Hypothetical results never alter canonical scores. See [Safety Score availability](https://pharos.watch/api/reference/#safety-score-availability).",
    tags: ["Risk"],
    headerProfile: "dependency-scenarios",
    responseSchema: "DependencyScenariosResponse",
    postman: { noAuth: true },
  },
  "depeg-resolver": {
    referenceOrder: 11,
    summary: "Depeg Duration Resolver",
    description:
      "Per active confirmed depeg: a mechanistic resolution outlook (terminal vs recoverable) and a stratified empirical duration estimate with per-horizon resolution likelihood. Since 2026-09-28, unknown audit verdicts fail closed; DDR excludes false_positive/disputed/no_data, PegScore only false_positive/disputed. Null keeps legacy eligibility.",
    tags: ["Risk", "Peg Monitoring"],
    responseSchema: "DdrResponse",
  },
  "depeg-resolver-review": {
    referenceOrder: 12,
    summary: "Depeg Duration Resolver Reviewer",
    description:
      "Review of stored DDR predictions against later depeg-event outcomes, including recovery-likelihood accuracy and observed-minus-predicted recovery duration error.",
    tags: ["Risk", "Peg Monitoring"],
    responseSchema: "DdrrResponse",
  },
  "redemption-backstops": {
    referenceOrder: 33,
    summary: "Redemption backstops",
    description: "Modeled issuer/protocol redemption routes and effective-exit scoring for configured assets.",
    tags: ["Risk", "Reserves"],
    responseSchema: "RedemptionBackstopsResponse",
  },
  "stress-signals": {
    referenceOrder: 41,
    summary: "Stress signals",
    description: "DEWS-style stress signals for the stablecoin universe or one selected asset. Each current row publishes assessedAt, freshBudgetSec, degradedBudgetSec and newestReturnedComputedAt alongside its generation and ageClassification. Aggregate retainedLastValid compares against the newest returned generation; single-asset rows publish a null comparison basis.",
    tags: ["Risk", "Peg Monitoring"],
    responseSchema: "StressSignalsResponse",
    parameters: [STABLECOIN_QUERY_PARAM, DAYS_PARAM],
    postman: {
      query: { stablecoin: "{{stablecoinId}}", days: "{{days}}" },
    },
  },
  "stability-index": {
    referenceOrder: 28,
    summary: "Pharos Stability Index",
    description: "PSI and history, with optional `current.aggregateUniverse` (`core-stablecoins-v1` or `core-stablecoins-v2`). Daily components preserve null versus observed zero; partial averages disclose `dailyProvenance.componentSampleCounts`. All-day averaging and mixed-version provenance remain intact; `componentsUnavailable` names gaps. Legacy counts remain unknown. Partial samples retain unpriced-event diagnostics and stored `current.inputDegradation.supplyUnavailableIds` / `carriedSupplyIds` / `trendUnavailableIds`. A DefiLlama-outage carry (`supplyRestored` with `supplyRestoreMode: \"outage-fallback\"`) remains an index weight but is excluded from `universeCoverage.admittedSupply` and never claimed as an observation; routine main-path carries keep their existing treatment. Unavailable supply is excluded from denominators and contributors, and unusable aggregate market-cap or paired trend inputs retain the previous sample, never invented zero.",
    tags: ["Risk"],
    responseSchema: "StabilityIndexResponse",
    parameters: [
      {
        name: "detail",
        in: "query",
        schema: { type: "boolean" },
        description: "Includes components and full-history streak/event-score aggregates with source and response clocks.",
      },
      {
        name: "days",
        in: "query",
        schema: { type: "integer", minimum: 30, maximum: 365 },
        description: "Requires detail=true. Bounds rich history only; aggregates use full history. Omit for unbounded history.",
      },
    ],
    postman: {
      name: "Stability index",
      query: { detail: "true" },
    },
  },
  "blacklist": {
    referenceOrder: 8,
    summary: "Blacklist events",
    description: "Normalized issuer freeze, unfreeze, blacklist, and destruction events with optional uppercase symbol, chain display-name or chain ID, event type, search, sort, exact-count, and pagination filters. Responses include `chainId` join keys; the `chain` query filter is display-name based. To continue, pass nextCursor URL-encoded as cursor with the same filters, sortBy, sortDirection and limit, and omit offset. Stop when nextCursor is null. The maximum offset is 25,000, and totalExact: false means total is a lower bound.",
    tags: ["Blacklist"],
    responseSchema: "BlacklistResponse",
    parameters: [
      BLACKLIST_STABLECOIN_SYMBOL_QUERY_PARAM,
      {
        name: "chain",
        in: "query",
        schema: { type: "string" },
        description: "Optional exact chain display-name filter, for example `Ethereum` or `Tron`. Use response `chainId` fields for programmatic joins.",
      },
      {
        name: "chainId",
        in: "query",
        schema: { type: "string" },
        description: "Optional canonical chain-registry ID filter, for example `ethereum` or `tron`. When both `chain` and `chainId` are supplied, they must identify the same chain.",
      },
      {
        name: "eventType",
        in: "query",
        schema: { type: "string", enum: ["blacklist", "unblacklist", "destroy"] },
        description: "Optional event type filter.",
      },
      {
        name: "q",
        in: "query",
        schema: { type: "string" },
        description: "Optional case-insensitive affected-address substring search.",
      },
      {
        name: "sortBy",
        in: "query",
        schema: { type: "string", enum: ["date", "stablecoin", "chain", "event"] },
        description: "Sort field. Defaults to `date`.",
      },
      {
        name: "sortDirection",
        in: "query",
        schema: { type: "string", enum: ["asc", "desc"] },
        description: "Sort direction. Defaults to `desc`.",
      },
      {
        name: "limit",
        in: "query",
        schema: { type: "integer", minimum: 0, maximum: 1000 },
        description: "Maximum number of events to return. Defaults to 1000; `0` maps to the default.",
      },
      OFFSET_QUERY_PARAM,
      CURSOR_QUERY_PARAM,
      INCLUDE_TOTAL_QUERY_PARAM,
    ],
    postman: {
      query: {
        stablecoin: "{{blacklistStablecoinSymbol}}",
        chain: "Ethereum",
        chainId: "ethereum",
        eventType: "blacklist",
        q: "",
        sortBy: "date",
        sortDirection: "desc",
        limit: "{{limit}}",
        offset: "0",
        includeTotal: "true",
      },
    },
  },
  "blacklist-summary": {
    referenceOrder: 9,
    summary: "Blacklist summary",
    description: "Blacklist summary statistics, chart data, chain options, manifest-derived coverage metadata, and freeze-ledger data-quality context. Prefer tracked freeze-ledger fields over legacy active-state fields for public frozen exposure.",
    tags: ["Blacklist"],
    responseSchema: "BlacklistSummaryResponse",
  },
  "mint-burn-flows": {
    referenceOrder: 39,
    summary: "Mint and burn flows",
    description: "Mint/burn flow aggregates and pressure for closed UTC hours, with token-bound bridge exclusions and a dense `hourly` series: proven quiet hours are zero, while unproved gaps carry `netFlowUsd: null` and incomplete `scanCoverage`. Bridge exclusions require token-bound per-movement receipt evidence for CCTP v1/v2, reviewed CCIP pools and LayerZero OFT; unrelated rows in the same transaction remain economic candidates, and forward decoding does not repair historical classification. `window` publishes `[start,end)` boundaries and `semantics: closed-utc-hours`; `end` is the current UTC hour boundary, excluding the open hour. The `hourly` series is dense: every closed UTC hour in `[window.start,window.end)` appears (current request limit: 720 hours). An absent stored row becomes net zero only with per-hour scan proof and complete classification; otherwise `netFlowUsd` is null and `scanCoverage.complete` is false. Zero gross values in an unproved hour are empty observed subtotals, never proof of quiet. Aggregate and per-coin responses add optional `hourlyScope: {chainIds, label}` describing the hourly constituents, including proven isolated legs. `scope` retains admitted totals and gauge scope; chart and hourly-volume disclosures use `hourlyScope`, while net and leader disclosures use `scope`. Readers predating the optional field ignore it. Daily nets and rolling means require every included hour; cumulative net stops at the first unavailable hour. Requested `hours` controls the aggregate series or per-coin totals; aggregate coin interpretation stays 24h, and 7d/30d/90d nets share that end. Signed nets are `null` when matching `valuation` is `partial`; gross volumes remain known-valuation lower bounds. Direction is withheld unless missing valuation cannot change it; pressure requires a complete 24h window and non-partial baseline. `gauge.score` re-weights over published pressures; `partialValuationInputs`, `partialValuationMcapUsd` and `scoredMcapUsd` disclose withheld weighted inputs and bound the full-cohort score by `(scoredMcapUsd·score ± 100·partialValuationMcapUsd) / (scoredMcapUsd + partialValuationMcapUsd)`. Flight-to-quality is withheld unless exact or provably inactive. Legacy `unknown` valuation keeps labelled nets until those buckets age out.",
    tags: ["Flows"],
    responseSchema: "MintBurnFlowsResponse",
    parameters: [STABLECOIN_QUERY_PARAM, HOURS_PARAM],
    postman: {
      query: { stablecoin: "{{stablecoinId}}", hours: "168" },
    },
  },
  "mint-burn-events": {
    referenceOrder: 40,
    summary: "Mint and burn events",
    description: "Normalized issuance event stream for supported stablecoins with cursor or offset pagination. Since 2026-09-28 (mint-burn-flow v6.23) `amountUsd` is set only from a price whose actual observation time is within 24 hours either side of the event, and `priceTimestamp` is that observation time: `priceSource` `supply-history-daily` / `supply-history-heal` for a daily snapshot price with a recorded observation clock (never its day label; nominal par is never stored), `price-cache-event-window` / `price_cache_heal` for a replay-safe observed cache price (never a legacy `protocol-redeem` par row of a nominal-par route); the candidate observed closest to the event wins. Events without such evidence keep `amountUsd: null`; this includes NAV tokens whose latest observation is more than 24 hours from the event (for example over weekends). Older rows may still carry `price-cache-current` with a run-time `priceTimestamp`, or `supply-history-daily` with the snapshot day as `priceTimestamp`.",
    tags: ["Flows"],
    responseSchema: "MintBurnEventsResponse",
    parameters: [
      REQUIRED_STABLECOIN_QUERY_PARAM,
      {
        name: "direction",
        in: "query",
        schema: { type: "string", enum: ["mint", "burn"] },
        description: "Optional direction filter.",
      },
      {
        name: "chain",
        in: "query",
        schema: { type: "string" },
        description: "Optional chain ID within the stablecoin's configured issuance scope.",
      },
      {
        name: "burnType",
        in: "query",
        schema: { type: "string", enum: ["effective_burn", "bridge_burn", "review_required"] },
        description: "Optional burn classification filter.",
      },
      {
        name: "scope",
        in: "query",
        schema: { type: "string", enum: ["all", "counted"] },
        description: "`counted` returns only rows used in economic-flow aggregates. Defaults to `all`.",
      },
      {
        name: "minAmount",
        in: "query",
        schema: { type: "number", minimum: 0 },
        description: "Minimum USD amount; unpriced rows are excluded when this filter is used.",
      },
      {
        name: "limit",
        in: "query",
        schema: { type: "integer", minimum: 1, maximum: 500 },
        description: "Maximum number of records to return. Defaults to 50.",
      },
      OFFSET_QUERY_PARAM,
      {
        name: "cursor",
        in: "query",
        schema: { type: "string" },
        description: "Opaque keyset cursor returned as nextCursor; cannot be combined with a non-zero offset.",
      },
      INCLUDE_TOTAL_QUERY_PARAM,
    ],
    postman: {
      query: {
        stablecoin: "{{stablecoinId}}",
        direction: "",
        chain: "ethereum",
        burnType: "",
        scope: "all",
        minAmount: "0",
        limit: "{{limit}}",
        offset: "0",
        includeTotal: "true",
      },
    },
  },
  "yield-rankings": {
    referenceOrder: 36,
    summary: "Yield rankings",
    description: "Yield-bearing stablecoin rankings with safety, benchmark-aware context, and optional publication/source-risk metadata fields. `?projection=summary` returns the compact workbench contract instead of the detailed rows. Both detailed and `?projection=summary` rows carry `listingClass` under Listing Policy 2.0.",
    tags: ["Yield"],
    responseSchema: "YieldRankingsResponse",
    additionalResponseSchemas: ["YieldRankingsSummaryResponse"],
    parameters: [
      {
        name: "projection",
        in: "query",
        schema: { type: "string", enum: [YIELD_SUMMARY_QUERY.projection] },
        description: "Returns the compact Yield workbench contract while preserving the detailed response as the default.",
      },
      {
        name: "sourceClock",
        in: "query",
        schema: { type: "string", enum: [YIELD_SUMMARY_QUERY.sourceClock] },
        description: "With `projection=summary`, includes the selected source fetch clock (`provenance.sourceFetchedAt`) when published. Detailed rows always include it.",
      },
    ],
    postman: {
      query: { projection: "", sourceClock: "" },
    },
  },
  "yield-adapter-manifest": {
    referenceOrder: 37,
    summary: "Yield adapter manifest",
    description:
      "The yield adapter manifest lists `onchain`, `protocol-api`, `rate-derived`, `price-derived`, and `intentional-gap` families and retains `defillama` and `defillama-auto` in its schema for compatibility with older responses. For each yield-bearing asset it provides the runtime source key when known, a key pattern for runtime-resolved or disabled strategies, label, chain and project hints, lifecycle state, any reviewed quarantine reason, and methodology version.",
    tags: ["Yield"],
    responseSchema: "YieldAdapterManifestResponse",
  },
  "yield-history": {
    referenceOrder: 38,
    summary: "Yield history",
    description: "Historical yield observations for a stablecoin, with optional publication/source-risk metadata fields.",
    tags: ["Yield", "History"],
    responseSchema: "YieldHistoryResponse",
    parameters: [
      REQUIRED_STABLECOIN_QUERY_PARAM,
      YIELD_HISTORY_DAYS_PARAM,
      YIELD_HISTORY_MODE_PARAM,
      {
        name: "sourceKey",
        in: "query",
        schema: { type: "string" },
        description: "Required with `mode=source`; filters history to a single source key.",
      },
    ],
    postman: [
      {
        folder: "Historical data",
        order: 2,
        name: "Yield history - best source",
        description: `Historical best-source yield observations for a required stablecoin. \`days\` accepts ${STABLECOIN_HISTORY_QUERY_CONTRACTS.yield.minDays}-${STABLECOIN_HISTORY_QUERY_CONTRACTS.yield.maxDays}; \`mode=best\` returns rows selected as best source at publication time.`,
        query: { stablecoin: "{{stablecoinId}}", days: "{{days}}", mode: "best" },
      },
      {
        folder: "Historical data",
        order: 3,
        name: "Yield history - source key",
        description: "Source-specific historical yield observations. `mode=source` requires a stablecoin id plus `sourceKey` for the source series to inspect.",
        query: {
          stablecoin: "{{yieldSourceStablecoinId}}",
          days: "{{days}}",
          mode: "source",
          sourceKey: "{{yieldSourceKey}}",
        },
      },
    ],
  },
  "chains": {
    referenceOrder: 5,
    summary: "Chains",
    description: "Chain-level stablecoin aggregates with Chain Health Scores; pass `chain` for full per-chain coin detail rows. `_meta` discloses assessment time and the route's 1800/3600-second freshness bands; an unavailable or degraded Safety Score dependency can also downgrade the verdict. Cache lifetime is bounded by remaining fresh runway. Since 2026-09-27 chain accounting is raw: `chainAttributedTotalUsd` is the unclamped sum of the published chain rows (previously capped at `globalTotalUsd`), each `dominanceShare` is `totalUsd / globalTotalUsd` without rescaling (shares can sum above 1 when chain rows over-attribute supply), `attributionDiscrepancyUsd` is the signed `chainAttributedTotalUsd - globalTotalUsd`, `unattributedTotalUsd` is its positive residual, and `dominanceGeometryTotalUsd` (`max(global, attributed)`) is a bar-geometry denominator, never a share label. `supplyCoverage` and per-chain `unavailableSupplyObservationCount` count unobserved aggregate and chain supply excluded from those totals. Since Chain Health v1.6, zero peg coverage publishes `healthFactors.pegStability: null`; partial coverage publishes the observed-only factor with `pegStabilityCoverage`. Since v1.7, `healthScore`/`healthBand` also publish for partial coverage with `pegStabilityCoverage.coverage >= " + PEG_COVERAGE_COMPOSITE_MIN + "`; below that they are null. `neutralImputedSupplyUsd` is zero for new payloads; old cached payloads retain their original methodology. Since 2026-09-28 the unused V8 fields `_meta.dependencies.reportCards.inputsStale` and `_meta.dependencies.reportCards.staleInputs` are removed from the public contract; dependency status, age, and reason are unchanged.",
    tags: ["Chains"],
    responseSchema: "ChainsResponse",
    parameters: [CHAIN_QUERY_PARAM],
  },
  "non-usd-share": {
    referenceOrder: 4,
    responseSchema: "NonUsdShareResponse",
    summary: "Non-USD share",
    description: "Current and historical market share of tracked non-USD peg groups for market-structure views.",
    tags: ["Market Structure", "History"],
    parameters: [NON_USD_SHARE_DAYS_PARAM],
    postman: {
      query: { days: "{{days}}" },
    },
  },
  "supply-history": {
    referenceOrder: 18,
    summary: "Supply history",
    description: `Historical supply series for a stablecoin. Bounded days defaults to ${STABLECOIN_HISTORY_QUERY_CONTRACTS.supply.defaultDays}; range=all returns every retained daily observation under the same completed-snapshot fence. Nullable observations and producer freshness metadata are preserved. Each row carries nullable supplyProvenance (v6.59): null means chain coverage was not recorded, never complete.`,
    tags: ["History"],
    responseSchema: "SupplyHistoryResponse",
    parameters: [REQUIRED_STABLECOIN_QUERY_PARAM, SUPPLY_HISTORY_DAYS_PARAM, SUPPLY_HISTORY_RANGE_PARAM],
    postman: [
      {
        order: 0,
        query: { stablecoin: "{{stablecoinId}}", days: "365" },
      },
      {
        name: "Supply history (all retained)",
        order: 0,
        query: { stablecoin: "{{stablecoinId}}", range: "all" },
      },
    ],
  },
  "safety-score-history": {
    referenceOrder: 34,
    summary: "Safety score history",
    deprecated: true,
    description:
      "Deprecated (30-day notice started 2026-12-22; planned retirement 2027-01-22, when this route will return 410 Gone pointing to /api/safety-score-history-v2). Legacy bounded long-range safety-score history for a stablecoin; migrate to /api/safety-score-history-v2 (which retains pre-V2 rows in legacyHistory).",
    tags: ["Risk", "History"],
    responseSchema: "SafetyScoreHistoryResponse",
    parameters: [REQUIRED_STABLECOIN_QUERY_PARAM, SAFETY_SCORE_HISTORY_DAYS_PARAM],
    postman: {
      folder: "Historical data",
      order: 4,
      query: { stablecoin: "{{stablecoinId}}", days: "3650" },
    },
  },
  "safety-score-history-v2": {
    referenceOrder: 35,
    summary: "Safety score history (identity-aware)",
    description:
      "Boundary-aware safety-score history with model identity, transition kinds, read-time `boundaryCause` on methodology boundaries, and optional unmatched pre-V2 `legacyHistory`.",
    tags: ["Risk", "History"],
    responseSchema: "SafetyScoreHistoryV2Response",
    parameters: [REQUIRED_STABLECOIN_QUERY_PARAM, SAFETY_SCORE_HISTORY_DAYS_PARAM],
    postman: {
      folder: "Historical data",
      order: 5,
      query: { stablecoin: "{{stablecoinId}}", days: "3650" },
    },
  },
  "daily-digest": {
    referenceOrder: 19,
    summary: "Daily digest",
    description: "Latest AI-generated stablecoin market digest. With no eligible edition, all eleven response fields are explicitly null.",
    tags: ["Digest"],
    responseSchema: "DailyDigestResponse",
    postman: {
      order: 5,
    },
  },
  "digest-archive": {
    referenceOrder: 20,
    summary: "Digest archive",
    description: "Daily and weekly digest archive. The default response is bounded to the latest 365 rows. Use history=all and follow pagination.nextCursor until null for complete history within a captured insertion horizon; edition numbers are assigned before pagination.",
    tags: ["Digest"],
    responseSchema: "DigestArchiveResponse",
    parameters: [
      { name: "history", in: "query", required: false, schema: { type: "string", enum: ["all"] },
        description: "Opt into bounded cursor pages of complete retained history." },
      { name: "cursor", in: "query", required: false, schema: { type: "string" },
        description: "Continuation returned by pagination.nextCursor; requires history=all. Reuse unchanged." },
    ],
    postman: {
      order: 6,
    },
  },
  "digest-snapshot": {
    referenceOrder: 21,
    headerProfile: "cache-only",
    summary: "Digest snapshot",
    description: "Build-time digest context snapshot for a specific digest date, carrying optional `inputData.aggregateUniverse` and `prevInputData.aggregateUniverse` (`core-stablecoins-v1` or `core-stablecoins-v2`; equal universes are required for `comparison.supplyComparable`). An elapsed UTC day is archive data; an in-progress day omits `blacklistSummary` and uses the standard 5-minute profile because its cohort is not complete.",
    tags: ["Digest"],
    responseSchema: "DigestSnapshotResponse",
    parameters: [
      {
        name: "date",
        in: "query",
        required: true,
        schema: { type: "string" },
        description: "Digest date slug, for example `2026-03-16`.",
      },
    ],
    postman: {
      order: 7,
      query: { date: "{{digestDate}}" },
    },
  },
  "snapshots-index": {
    referenceOrder: 22,
    headerProfile: "cache-only",
    responseSchema: "SnapshotsIndexResponse",
    summary: "Public snapshot index",
    description:
      "Listing of available daily public snapshots with content hashes and methodology versions, newest first. Keyset-paginated: pass `pagination.nextCursor` as `cursor` while `pagination.hasMore` is true.",
    tags: ["Digest"],
    parameters: [
      {
        name: "limit",
        in: "query",
        schema: { type: "integer", minimum: SNAPSHOT_INDEX_LIMIT_QUERY.min, maximum: SNAPSHOT_INDEX_LIMIT_QUERY.max },
        description: `Maximum number of snapshot dates to return. Defaults to ${SNAPSHOT_INDEX_LIMIT_QUERY.default}.`,
      },
      {
        name: "cursor",
        in: "query",
        schema: { type: "string" },
        description: "Exclusive upper bound `YYYY-MM-DD` returned as `pagination.nextCursor`; pages older dates.",
      },
    ],
    postman: { order: 8 },
  },
  "snapshot-day": {
    referenceOrder: 23,
    headerProfile: "immutable-snapshot",
    summary: "Public snapshot for a single day",
    description:
      "Full per-day public dataset snapshot (camelCase). Immutable artifact keyed by YYYY-MM-DD; served unchanged with identity, ETag, and public, immutable, max-age=1y cache headers. Archive validation also applies to coin projections; live producers remain strict. Pre-9.15 cards may retain nullable `stressStateDigest`. Report7 uses recorded pre-10.11 routes and methodology-specific witness/obligation counts; see [historical contracts](https://pharos.watch/docs/report-cards/#report-schema-v8).",
    tags: ["Digest", "History"],
    parameters: [
      DATE_PATH_PARAM,
    ],
    postman: {
      order: 9,
      path: DYNAMIC_API_PATHS.snapshotDay.template.replace(":date", "{{snapshotDate}}"),
      description: "2026-10-25 is only an example. Use a snapshots[].snapshotDate returned by /api/snapshots/index (API key required).",
    },
  },
  "snapshot-coin": {
    referenceOrder: 24,
    headerProfile: "immutable-snapshot",
    responseSchema: "SnapshotCoinResponse",
    summary: "Public snapshot projection for a single coin",
    description:
      "Per-coin slice of a daily snapshot (camelCase). Immutable artifact keyed by YYYY-MM-DD + stablecoin id; served with public, immutable, max-age=1y cache headers.",
    tags: ["Digest", "Stablecoins", "History"],
    parameters: [
      DATE_PATH_PARAM,
      {
        name: "stablecoinId",
        in: "path",
        required: true,
        schema: { type: "string" },
        description: "Stablecoin id (lowercase-kebab).",
      },
    ],
    postman: {
      order: 10,
      path: DYNAMIC_API_PATHS.snapshotCoin.template.replace(":date", "{{snapshotDate}}").replace(":id", "{{stablecoinId}}"),
      description: "2026-10-25 is only an example. Use a snapshots[].snapshotDate returned by /api/snapshots/index (API key required).",
    },
  },
  "public-status-history": {
    referenceOrder: 26,
    summary: "Public status history",
    description: "Bounded, public-safe status timeline for the Pharos system.",
    tags: ["Status"],
    headerProfile: "cache-only",
    responseSchema: "PublicStatusHistoryResponse",
    parameters: [
      LIMIT_PARAM,
      {
        name: "window",
        in: "query",
        schema: { type: "string", enum: ["24h", "7d", "30d"] },
        description: "Status history window.",
      },
    ],
    postman: {
      query: { window: "7d", limit: "{{limit}}" },
    },
  },
  "telegram-pulse": {
    referenceOrder: 27,
    summary: "Telegram pulse",
    description: "Lightweight public Telegram adoption and delivery-health aggregates.",
    tags: ["Status"],
    responseSchema: "TelegramPulseResponse",
    postman: {
      folder: "Flows, blacklist, yield, and chains",
    },
  },
  "risk-check": {
    referenceOrder: 42,
    summary: "Unified risk check",
    description: `Single-call risk-gate snapshot for up to ${RISK_CHECK_MAX_ASSETS} stablecoins by canonical ID or chain:address contract. Combines Safety Score, DEWS, peg/depeg state, DDR outlook, DEX liquidity, redemption backstop, freeze controls, and MiCA/GENIUS compliance with per-producer freshness metadata. Requires a commercial or institutional API key.`,
    tags: ["Risk"],
    headerProfile: "risk-check",
    responseSchema: "RiskCheckResponse",
    parameters: [
      {
        name: "ids",
        in: "query",
        schema: { type: "string" },
        description: `Comma-separated canonical Pharos stablecoin IDs (up to ${RISK_CHECK_MAX_ASSETS} total assets across ids and contracts).`,
        example: "usdc-circle,usdt-tether",
      },
      {
        name: "contracts",
        in: "query",
        schema: { type: "string" },
        description: "Comma-separated chain:address tuples (for example `ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48`).",
        example: "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      },
    ],
    postman: {
      query: { ids: "usdc-circle,usdt-tether" },
    },
  },
  "resolve": {
    referenceOrder: 43,
    summary: "Resolve contract address or ID",
    description: `Resolve on-chain contract addresses, chain:address batches (up to ${RESOLVE_MAX_CONTRACTS}), canonical IDs, or CoinGecko IDs to Pharos stablecoin identities and deployments. Available to all authenticated API keys.`,
    tags: ["Stablecoins"],
    headerProfile: "cache-only",
    responseSchema: "ResolveResponse",
    parameters: [
      {
        name: "chain",
        in: "query",
        schema: { type: "string" },
        description: "Canonical chain ID, alias, numeric EVM chain ID, or CAIP-2 `eip155:<id>` (pair with `address`).",
        example: "ethereum",
      },
      {
        name: "address",
        in: "query",
        schema: { type: "string" },
        description: "Token contract address (with `chain` for an exact lookup, or alone to check cross-chain matches).",
        example: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      },
      {
        name: "id",
        in: "query",
        schema: { type: "string" },
        description: "Canonical Pharos stablecoin ID for reverse deployment lookup.",
        example: "usdc-circle",
      },
      {
        name: "geckoId",
        in: "query",
        schema: { type: "string" },
        description: "CoinGecko coin ID for reverse deployment lookup.",
        example: "usd-coin",
      },
      {
        name: "contracts",
        in: "query",
        schema: { type: "string" },
        description: `Comma-separated chain:address batch (up to ${RESOLVE_MAX_CONTRACTS} entries).`,
        example: "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48,base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      },
    ],
    postman: {
      query: { chain: "ethereum", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
    },
  },
  "compliance": {
    referenceOrder: 44,
    summary: "Compliance registry (MiCA & GENIUS)",
    description: "Structured EU MiCA and US GENIUS Act compliance assessments across tracked stablecoins, with statutory regime-state context and explicit not-reviewed provenance. Requires a commercial or institutional API key.",
    tags: ["Compliance"],
    responseSchema: "ComplianceListResponse",
    parameters: [
      {
        name: "regime",
        in: "query",
        schema: { type: "string", enum: ["mica", "genius", "all"] },
        description: "Restrict results to assets reviewed under a specific regime.",
        example: "mica",
      },
      {
        name: "micaStatus",
        in: "query",
        schema: { type: "string", enum: [...MICA_STATUS_VALUES, "unreviewed"] },
        description: "Filter by EU MiCA status or `unreviewed`.",
        example: "authorized",
      },
      {
        name: "geniusStatus",
        in: "query",
        schema: { type: "string", enum: [...GENIUS_AUTHORIZATION_STATUS_VALUES, "unreviewed"] },
        description: "Filter by U.S. GENIUS Act authorization status or `unreviewed`.",
        example: "official-application-pending",
      },
      {
        name: "tokenType",
        in: "query",
        schema: { type: "string", enum: [...MICA_TOKEN_TYPE_VALUES] },
        description: "Filter by EU MiCA token classification (`EMT` or `ART`).",
        example: "EMT",
      },
      {
        name: "peg",
        in: "query",
        schema: { type: "string" },
        description: "Filter by peg currency code (for example `USD` or `EUR`).",
        example: "USD",
      },
      {
        name: "includePreLaunch",
        in: "query",
        schema: { type: "boolean" },
        description: "Include tracked pre-launch stablecoins alongside active assets.",
        example: false,
      },
    ],
    postman: {
      query: { regime: "mica", micaStatus: "authorized" },
    },
  },
  "compliance-coin": {
    referenceOrder: 45,
    summary: "Compliance profile for one stablecoin",
    description: "EU MiCA and US GENIUS Act assessment for one canonical stablecoin ID, preserving unreviewed nulls and tri-state disclosure flags. Requires a commercial or institutional API key.",
    tags: ["Compliance"],
    responseSchema: "ComplianceCoinResponse",
    parameters: [STABLECOIN_ID_PARAM],
    postman: {
      path: DYNAMIC_API_PATHS.complianceCoin.template.replace(":id", "{{stablecoinId}}"),
    },
  },
} as const satisfies Record<PublicApiEndpointKey, Omit<PublicArtifactInput<PublicApiEndpointKey>, "key">>;

export const PUBLIC_API_ARTIFACT_ENDPOINTS = Object.entries(PUBLIC_API_ARTIFACT_INPUTS)
  .map(([key, input]) => definePublicArtifact({ key: key as PublicApiEndpointKey, ...input }));

export const PUBLIC_STATIC_POSTMAN_REQUESTS = [
  {
    name: "Stablecoin Cemetery dataset - JSON",
    path: "/datasets/stablecoin-cemetery.json",
    noAuth: true,
    base: "site",
    description: "Citation-ready JSON export of failed, abandoned, depegged, and discontinued stablecoins.",
  },
  {
    name: "Stablecoin Cemetery dataset - CSV",
    path: "/datasets/stablecoin-cemetery.csv",
    noAuth: true,
    base: "site",
    description: "Tabular CSV export of the Stablecoin Cemetery dataset.",
  },
  {
    name: "LLM index",
    path: "/llms.txt",
    noAuth: true,
    base: "site",
    description: "LLM-facing route and documentation index for Pharos.",
  },
] as const satisfies readonly PostmanStaticRequest[];
