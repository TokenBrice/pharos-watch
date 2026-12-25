/**
 * Pure filter primitives for the Pharos Screener.
 *
 * URL params are flat and human-friendly (e.g. `?dewsMin=40&mechanisms=cdp,fiat-cash`).
 * Encoding/decoding goes through W1-F's URL codec in `src/lib/url-state.ts`.
 *
 * This module owns:
 *   - The `ScreenerFilters` shape.
 *   - The `SCREENER_URL_SCHEMA` codec schema.
 *   - `applyFilters()`, the pure filter pipeline applied to merged rows.
 *
 * Jurisdiction is not on the slim client-registry (only on the fat
 * server-side `StablecoinMeta`). Deferred to v2 per brief escalation rule.
 */
import { createTableComparator } from "@/lib/table-comparator";
import {
  BLACKLIST_STATUS_BUCKET_ORDER,
  resolveBlacklistStatusBucket,
  type BlacklistStatusBucketKey,
} from "@shared/lib/blacklist-status-buckets";
import type { BlacklistStatus } from "@shared/lib/report-card-blacklist-matchers";
import {
  MINT_AUTHORITY_FILTER_VALUES,
  MINT_AUTHORITY_SCORE_FILTER_VALUES,
  type MintAuthorityScoreFilterValue,
  type MintAuthorityStatusKind,
} from "@shared/lib/classification";
import type { UrlStateSchema } from "@/lib/url-state";
import {
  GOVERNANCE_TYPE_VALUES,
  MECHANISM_ARCHETYPE_VALUES,
} from "@shared/types/stablecoin-taxonomy";
import { PEG_METADATA } from "@shared/lib/classification";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import type { ReportCardsV9TableCard } from "@shared/types/report-cards-v9-projections";
import { CUSTODY_MODEL_VALUES } from "@shared/types/custody";
import type { CoinState, CoinStateKind } from "@shared/lib/coin-state";
import type { ThreatBand } from "@shared/lib/classification";
import { ReportCardGradeSchema } from "@shared/types/report-card-grade";
import {
  type CustodyModel,
} from "@shared/types/custody";
import {
  type PegCurrency,
} from "@shared/types/core";
import {
  type ReportCardGrade,
} from "@shared/types/report-card-grade";
import {
  type V9QualityPillar,
} from "@shared/types/safety-score-v9";
import {
  GENIUS_AUTHORIZATION_STATUS_VALUES,
  MICA_STATUS_VALUES,
  type GeniusAuthorizationStatus,
  type MicaStatus,
} from "@shared/types/compliance-vocabulary";
import {
  RedemptionRouteFamilySchema,
  type RedemptionRouteFamily,
} from "@shared/types/redemption";
import type {
  GovernanceType,
  MechanismArchetype,
  StablecoinStatus,
} from "@shared/types/stablecoin-taxonomy";

const SLUG_ITEM_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
function normalizeSlugItem(value: string): string | null {
  const lower = value.trim().toLowerCase();
  return SLUG_ITEM_PATTERN.test(lower) ? lower : null;
}

export const REDEMPTION_FAMILY_VALUES = RedemptionRouteFamilySchema.options;

export const PEG_VALUES = Object.keys(PEG_METADATA) as readonly PegCurrency[];
export const SAFETY_GRADE_VALUES = ReportCardGradeSchema.options;
const SCREENER_COIN_VALUES = CLIENT_TRACKED_STABLECOINS.map((coin) => coin.id);
export const SAFETY_EVIDENCE_VALUES = ["strong", "adequate", "limited", "insufficient", "nr"] as const;
export type SafetyEvidenceValue = (typeof SAFETY_EVIDENCE_VALUES)[number];

/** Blacklistability buckets: the reviewed status under its shared URL keys. */
const BLACKLISTABLE_VALUES = BLACKLIST_STATUS_BUCKET_ORDER;
export type BlacklistableValue = BlacklistStatusBucketKey;

/** Lifecycle rows published in the screener; policy-withheld records stay detail-only. */
export const SCREENER_LIFECYCLE_VALUES = ["active", "pre-launch", "frozen"] as const satisfies readonly StablecoinStatus[];

/** Exceptional states (`resolveCoinStates`) the screener filters on; lifecycle keeps its own filter. */
export const SCREENER_STATE_VALUES = ["critical", "depeg", "paused", "dews", "deadline"] as const satisfies readonly CoinStateKind[];
export type ScreenerStateValue = (typeof SCREENER_STATE_VALUES)[number];

export interface ScreenerFilters {
  coins: readonly string[];
  includeFunds: boolean;
  dewsMin: number;
  dewsMax: number;
  supplyMin: number;
  supplyMax: number;
  safetyGrades: readonly ReportCardGrade[];
  safetyScoreMin: number;
  safetyBackingMin: number;
  safetyExitMin: number;
  safetyControlMin: number;
  safetyEvidence: readonly SafetyEvidenceValue[];
  pegScoreMin: number;
  liquidityScoreMin: number;
  custodyModels: readonly CustodyModel[];
  types: readonly GovernanceType[];
  mechanisms: readonly MechanismArchetype[];
  pegs: readonly PegCurrency[];
  lifecycle: readonly StablecoinStatus[];
  states: readonly ScreenerStateValue[];
  blacklistable: readonly BlacklistableValue[];
  mintAuthority: readonly MintAuthorityStatusKind[];
  mintAuthorityScoreMin: number;
  mintAuthorityScores: readonly MintAuthorityScoreFilterValue[];
  entities: readonly string[];
  custodians: readonly string[];
  infra: readonly string[];
  hasBorrowExposure: boolean;
  mica: readonly MicaStatus[];
  genius: readonly GeniusAuthorizationStatus[];
  yieldMin: number;
  pysMin: number;
  redemptionFamily: readonly RedemptionRouteFamily[];
  chains: readonly string[];
}

/** Default scalar ranges. A value at the bound counts as "no filter". */
export const SCREENER_FILTER_DEFAULTS: ScreenerFilters = {
  coins: [],
  includeFunds: false,
  dewsMin: 0,
  dewsMax: 100,
  supplyMin: 0,
  supplyMax: 0,
  safetyGrades: [],
  safetyScoreMin: 0,
  safetyBackingMin: 0,
  safetyExitMin: 0,
  safetyControlMin: 0,
  safetyEvidence: [],
  pegScoreMin: 0,
  liquidityScoreMin: 0,
  custodyModels: [],
  types: [],
  mechanisms: [],
  pegs: [],
  lifecycle: [],
  states: [],
  blacklistable: [],
  mintAuthority: [],
  mintAuthorityScoreMin: 0,
  mintAuthorityScores: [],
  entities: [],
  custodians: [],
  infra: [],
  hasBorrowExposure: false,
  mica: [],
  genius: [],
  yieldMin: 0,
  pysMin: 0,
  redemptionFamily: [],
  chains: [],
};

/**
 * URL state schema consumed by W1-F's `decodeState` / `encodeState`.
 * Flat per-param keys — no nested groups, no fancy query builder.
 */
export const SCREENER_URL_SCHEMA: UrlStateSchema<ScreenerFilters> = {
  coins: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.coins,
    allowedValues: SCREENER_COIN_VALUES,
    maxItems: 8,
  },
  includeFunds: {
    kind: "boolean",
    defaultValue: SCREENER_FILTER_DEFAULTS.includeFunds,
  },
  dewsMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.dewsMin,
    min: 0,
    max: 100,
  },
  dewsMax: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.dewsMax,
    min: 0,
    max: 100,
  },
  supplyMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.supplyMin,
    min: 0,
  },
  supplyMax: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.supplyMax,
    min: 0,
  },
  safetyGrades: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.safetyGrades,
    allowedValues: SAFETY_GRADE_VALUES,
  },
  safetyScoreMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.safetyScoreMin,
    min: 0,
    max: 100,
  },
  safetyBackingMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.safetyBackingMin,
    min: 0,
    max: 100,
  },
  safetyExitMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.safetyExitMin,
    min: 0,
    max: 100,
  },
  safetyControlMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.safetyControlMin,
    min: 0,
    max: 100,
  },
  safetyEvidence: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.safetyEvidence,
    allowedValues: SAFETY_EVIDENCE_VALUES,
  },
  pegScoreMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.pegScoreMin,
    min: 0,
    max: 100,
  },
  liquidityScoreMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.liquidityScoreMin,
    min: 0,
    max: 100,
  },
  custodyModels: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.custodyModels,
    allowedValues: CUSTODY_MODEL_VALUES,
  },
  types: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.types,
    allowedValues: GOVERNANCE_TYPE_VALUES,
  },
  mechanisms: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.mechanisms,
    allowedValues: MECHANISM_ARCHETYPE_VALUES,
  },
  pegs: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.pegs,
    allowedValues: PEG_VALUES,
  },
  lifecycle: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.lifecycle,
    allowedValues: SCREENER_LIFECYCLE_VALUES,
  },
  states: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.states,
    allowedValues: SCREENER_STATE_VALUES,
  },
  blacklistable: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.blacklistable,
    allowedValues: BLACKLISTABLE_VALUES,
  },
  mintAuthority: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.mintAuthority,
    allowedValues: MINT_AUTHORITY_FILTER_VALUES,
  },
  mintAuthorityScoreMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.mintAuthorityScoreMin,
    min: 0,
    max: 100,
  },
  mintAuthorityScores: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.mintAuthorityScores,
    allowedValues: MINT_AUTHORITY_SCORE_FILTER_VALUES,
  },
  entities: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.entities,
    normalizeItem: normalizeSlugItem,
  },
  custodians: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.custodians,
    normalizeItem: normalizeSlugItem,
  },
  infra: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.infra,
    normalizeItem: normalizeSlugItem,
  },
  hasBorrowExposure: {
    kind: "boolean",
    defaultValue: SCREENER_FILTER_DEFAULTS.hasBorrowExposure,
  },
  mica: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.mica,
    allowedValues: MICA_STATUS_VALUES,
  },
  genius: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.genius,
    allowedValues: GENIUS_AUTHORIZATION_STATUS_VALUES,
  },
  yieldMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.yieldMin,
    min: 0,
    max: 100,
  },
  pysMin: {
    kind: "boundedNumber",
    defaultValue: SCREENER_FILTER_DEFAULTS.pysMin,
    min: 0,
    max: 100,
  },
  redemptionFamily: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.redemptionFamily,
    allowedValues: REDEMPTION_FAMILY_VALUES,
  },
  chains: {
    kind: "enumList",
    defaultValue: SCREENER_FILTER_DEFAULTS.chains,
    normalizeItem: normalizeSlugItem,
  },
};

export interface ScreenerRow {
  id: string;
  name: string;
  symbol: string;
  /** Lifecycle bucket: defaults to "active" when meta.status is absent. */
  lifecycle: StablecoinStatus;
  /** Policy 2.0 tokenized-fund class; excluded from default results unless `includeFunds` is enabled. */
  isTokenizedFund?: boolean;
  /** Mechanism archetype from the slim client registry (may be undefined). */
  mechanism: MechanismArchetype | null;
  /**
   * Whether the coin itself belongs to its resolved archetype. A commodity peg
   * that only inherits a parent's archetype stays in the universe; a mechanism
   * filter excludes it, matching the mechanism pages.
   */
  mechanismIncluded?: boolean;
  /** Governance type from `StablecoinClientMeta.flags`. */
  type: GovernanceType;
  /** Peg currency from `StablecoinClientMeta.flags`. */
  peg: PegCurrency;
  /**
   * USD circulating supply summed from peg buckets. `null` when the asset is absent from the
   * stablecoin list or its buckets are absent/empty/wholly invalid (e.g. pre-launch rows); `0` only
   * for an explicit observed zero. An active supply range never matches `null`.
   */
  supplyUsd: number | null;
  /** Percentage change against the comparable monthly USD baseline. */
  supplyChange30d: number | null;
  /** Signed readings. A missing event peak and a missing current quote are independent. */
  worstDeviationBps: number | null;
  currentDeviationBps: number | null;
  /** PegScore from peg-summary (0–100). null = unrated. */
  pegScore: number | null;
  /** DEWS stress score (0–100). null = unrated. */
  dewsScore: number | null;
  /** DEX Liquidity Score (0–100). null = unrated. */
  liquidityScore: number | null;
  /** Safety grade from report-cards. null = unrated. */
  safetyGrade: ReportCardGrade | null;
  /** Safety overall score (0–100). null = unrated. */
  safetyScore: number | null;
  ratingStatus: ReportCardsV9TableCard["ratingStatus"] | null;
  partialEvidence: ReportCardsV9TableCard["partialEvidence"];
  pillars?: ReportCardsV9TableCard["pillars"];
  safetyBackingScore: number | null;
  safetyExitScore: number | null;
  safetyControlScore: number | null;
  safetyEvidence: SafetyEvidenceValue | "pipeline-gap" | null;
  safetyWeakestPillar: V9QualityPillar | null;
  safetyWeakestScore: number | null;
  safetyBindingCapReason: string | null;
  custodyModel: CustodyModel;
  /** Blacklistability bucket. null = unspecified (no per-coin override). */
  blacklistable: BlacklistableValue | null;
  /** Curated mint-authority review bucket. "unknown" = no compact review. */
  mintAuthority: MintAuthorityStatusKind;
  /** Published Safety V9 mint-control component (0-100). null = not rated. */
  mintAuthorityScore: number | null;
  /** Score band bucket; null when the report-cards publication is unavailable. */
  mintAuthorityScoreBand: MintAuthorityScoreFilterValue | null;
  mintAuthorityScoreLabel: string | null;
  mintAuthorityScoreBandLabel: string | null;
  mintAuthorityScoreBadgeClassName: string | null;
  mintAuthorityScoreDetail: string | null;
  /** Exceptional states, highest first (`useCoinStates`); absent or empty means none known, not calm. */
  states?: readonly CoinState[];
  /** Published DEWS band beside `dewsScore`; null when unread. */
  dewsBand?: ThreatBand | null;
  /** Cross-domain facets (populated lazily for entity/infra/compliance/yield/redemption/chain filtering & export). */
  chains?: readonly string[];
  directEntityIds?: readonly string[];
  directCustodianIds?: readonly string[];
  directCustodianNames?: readonly string[];
  infraEntityIds?: readonly string[];
  infraNames?: readonly string[];
  hasBorrowExposure?: boolean;
  borrowProtocolIds?: readonly string[];
  micaStatus?: MicaStatus | null;
  geniusStatus?: GeniusAuthorizationStatus | null;
  yieldApy30d?: number | null;
  pysScore?: number | null;
  redemptionRouteFamily?: RedemptionRouteFamily | null;
}

export type ScreenerSortKey =
  | "name"
  | "supply"
  | "pegScore"
  | "dewsScore"
  | "liquidityScore"
  | "safetyScore"
  | "mintAuthorityScore";

export type ScreenerSortDirection = "asc" | "desc";

const compareScreenerRows = createTableComparator<ScreenerSortKey, ScreenerRow>({
  name: (row) => row.symbol || row.name,
  supply: (row) => row.supplyUsd,
  pegScore: (row) => row.pegScore,
  dewsScore: (row) => row.dewsScore,
  liquidityScore: (row) => row.liquidityScore,
  safetyScore: (row) => row.safetyScore,
  mintAuthorityScore: (row) => row.mintAuthorityScore,
});

export function sortScreenerRows(
  rows: readonly ScreenerRow[],
  sortKey: ScreenerSortKey,
  sortDirection: ScreenerSortDirection,
): ScreenerRow[] {
  const copy = [...rows];
  copy.sort((a, b) => compareScreenerRows(a, b, { key: sortKey, direction: sortDirection }));
  return copy;
}

export interface ScreenerFilterSourceState {
  loading: boolean;
  /** A publication, including a valid empty publication or retained data. */
  hasData: boolean;
  error?: unknown;
}

/** `clock` is the visitor's day clock (`useCoinStates().clockReady`), which deadline states need. */
export type ScreenerFilterSources = Record<"dews" | "report" | "peg" | "liquidity" | "clock", ScreenerFilterSourceState> & {
  yield?: ScreenerFilterSourceState;
  redemption?: ScreenerFilterSourceState;
  crossDomain?: ScreenerFilterSourceState;
};

function isScoreRangeActive(minValue: number, maxValue: number): boolean {
  return minValue > 0 || maxValue < 100;
}

function isSupplyRangeActive(minValue: number, maxValue: number): boolean {
  return minValue > 0 || maxValue > 0;
}

function passesRange(
  value: number | null | undefined,
  minValue: number,
  maxValue: number,
  active: boolean,
): boolean {
  if (!active) return true;
  if (value == null) return false;
  return value >= minValue && value <= maxValue;
}

function passesMinimum(value: number | null | undefined, minValue: number): boolean {
  if (minValue <= 0) return true;
  return value != null && value >= minValue;
}

export function resolveScreenerFilterDataState(
  filters: ScreenerFilters,
  sources: ScreenerFilterSources,
): "ready" | "loading" | "unavailable" {
  // Exact Picker inspection bypasses every broad predicate.
  if (filters.coins.length > 0) return "ready";
  const dewsActive = isScoreRangeActive(filters.dewsMin, filters.dewsMax);
  const reportActive =
    filters.safetyGrades.length > 0 ||
    filters.safetyScoreMin > 0 ||
    filters.safetyBackingMin > 0 ||
    filters.safetyExitMin > 0 ||
    filters.safetyControlMin > 0 ||
    filters.safetyEvidence.length > 0 ||
    filters.mintAuthorityScoreMin > 0 ||
    filters.mintAuthorityScores.length > 0;

  const crossDomainActive =
    filters.entities.length > 0 ||
    filters.custodians.length > 0 ||
    filters.infra.length > 0 ||
    filters.hasBorrowExposure ||
    filters.mica.length > 0 ||
    filters.genius.length > 0;
  const yieldActive = filters.yieldMin > 0 || filters.pysMin > 0;
  const redemptionActive = filters.redemptionFamily.length > 0;

  const required = [
    // A depeg or DEWS state comes from a live feed and a deadline state from the
    // day clock; the other curated notice states need neither.
    ...(dewsActive || filters.states.includes("dews") ? [sources.dews] : []),
    ...(filters.states.includes("depeg") ? [sources.peg] : []),
    ...(filters.states.includes("deadline") ? [sources.clock] : []),
    ...(reportActive ? [sources.report] : []),
    ...(filters.pegScoreMin > 0 ? [sources.peg] : []),
    ...(filters.liquidityScoreMin > 0 ? [sources.liquidity] : []),
    ...(crossDomainActive && sources.crossDomain ? [sources.crossDomain] : []),
    ...(yieldActive && sources.yield ? [sources.yield] : []),
    ...(redemptionActive && sources.redemption ? [sources.redemption] : []),
  ];
  if (required.some((source) => !source.hasData && (source.error || !source.loading))) return "unavailable";
  return required.some((source) => !source.hasData) ? "loading" : "ready";
}

/**
 * Apply scalar ranges and multi-select filters. Pure: no React, no
 * URL access. Rows missing a score do NOT pass that score's range filter
 * UNLESS the range matches the schema default (i.e. user has not narrowed
 * the range, so we don't want to hide unrated coins).
 */
export function applyFilters(rows: readonly ScreenerRow[], filters: ScreenerFilters): ScreenerRow[] {
  const dewsActive = isScoreRangeActive(filters.dewsMin, filters.dewsMax);
  const supplyActive = isSupplyRangeActive(filters.supplyMin, filters.supplyMax);

  const coinSet = filters.coins.length > 0 ? new Set(filters.coins) : null;
  const safetyGradeSet = filters.safetyGrades.length > 0 ? new Set(filters.safetyGrades) : null;
  const safetyEvidenceSet = filters.safetyEvidence.length > 0 ? new Set(filters.safetyEvidence) : null;
  const mechanismSet = filters.mechanisms.length > 0 ? new Set(filters.mechanisms) : null;
  const typeSet = filters.types.length > 0 ? new Set(filters.types) : null;
  const pegSet = filters.pegs.length > 0 ? new Set(filters.pegs) : null;
  const lifecycleSet = filters.lifecycle.length > 0 ? new Set(filters.lifecycle) : null;
  const blacklistableSet = filters.blacklistable.length > 0 ? new Set(filters.blacklistable) : null;
  const mintAuthoritySet = filters.mintAuthority.length > 0 ? new Set(filters.mintAuthority) : null;
  const mintAuthorityScoreSet = filters.mintAuthorityScores.length > 0 ? new Set(filters.mintAuthorityScores) : null;
  const custodyModelSet = filters.custodyModels.length > 0 ? new Set(filters.custodyModels) : null;
  const stateSet = filters.states.length > 0 ? new Set<CoinStateKind>(filters.states) : null;
  const entitySet = filters.entities.length > 0 ? new Set(filters.entities) : null;
  const custodianSet = filters.custodians.length > 0 ? new Set(filters.custodians) : null;
  const infraSet = filters.infra.length > 0 ? new Set(filters.infra) : null;
  const micaSet = filters.mica.length > 0 ? new Set(filters.mica) : null;
  const geniusSet = filters.genius.length > 0 ? new Set(filters.genius) : null;
  const redemptionFamilySet = filters.redemptionFamily.length > 0 ? new Set(filters.redemptionFamily) : null;
  const chainSet = filters.chains.length > 0 ? new Set(filters.chains) : null;

  return rows.filter((row) => {
    // Picker handoffs use `coins` as an exact inspection mode. The remaining
    // URL fields describe the reusable broad projection, but must not hide a
    // relaxed recommendation or a result admitted by a Picker-only gate.
    if (coinSet) return coinSet.has(row.id);
    if (!filters.includeFunds && row.isTokenizedFund) return false;
    if (!passesRange(row.dewsScore, filters.dewsMin, filters.dewsMax, dewsActive)) return false;
    if (!passesRange(row.supplyUsd, filters.supplyMin, filters.supplyMax || Infinity, supplyActive)) return false;
    if (safetyGradeSet) {
      if (!row.safetyGrade || !safetyGradeSet.has(row.safetyGrade)) return false;
    }
    if (!passesMinimum(row.safetyScore, filters.safetyScoreMin)) return false;
    if (!passesMinimum(row.safetyBackingScore, filters.safetyBackingMin)) return false;
    if (!passesMinimum(row.safetyExitScore, filters.safetyExitMin)) return false;
    if (!passesMinimum(row.safetyControlScore, filters.safetyControlMin)) return false;
    if (safetyEvidenceSet && (row.safetyEvidence === null || row.safetyEvidence === "pipeline-gap" || !safetyEvidenceSet.has(row.safetyEvidence))) return false;
    if (!passesMinimum(row.pegScore, filters.pegScoreMin)) return false;
    if (!passesMinimum(row.liquidityScore, filters.liquidityScoreMin)) return false;
    if (custodyModelSet && !custodyModelSet.has(row.custodyModel)) return false;
    if (mechanismSet) {
      if (!row.mechanism || row.mechanismIncluded === false || !mechanismSet.has(row.mechanism)) return false;
    }
    if (typeSet && !typeSet.has(row.type)) return false;
    if (pegSet && !pegSet.has(row.peg)) return false;
    if (lifecycleSet && !lifecycleSet.has(row.lifecycle)) return false;
    if (stateSet && !row.states?.some((state) => stateSet.has(state.kind))) return false;
    if (blacklistableSet) {
      if (!row.blacklistable || !blacklistableSet.has(row.blacklistable)) return false;
    }
    if (mintAuthoritySet && !mintAuthoritySet.has(row.mintAuthority)) return false;
    if (!passesMinimum(row.mintAuthorityScore, filters.mintAuthorityScoreMin)) return false;
    if (mintAuthorityScoreSet && (row.mintAuthorityScoreBand === null || !mintAuthorityScoreSet.has(row.mintAuthorityScoreBand))) return false;
    if (entitySet && !row.directEntityIds?.some((id) => entitySet.has(id))) return false;
    if (custodianSet && !row.directCustodianIds?.some((id) => custodianSet.has(id))) return false;
    if (infraSet && !row.infraEntityIds?.some((id) => infraSet.has(id))) return false;
    if (filters.hasBorrowExposure && !row.hasBorrowExposure) return false;
    if (micaSet && (!row.micaStatus || !micaSet.has(row.micaStatus))) return false;
    if (geniusSet && (!row.geniusStatus || !geniusSet.has(row.geniusStatus))) return false;
    if (!passesMinimum(row.yieldApy30d, filters.yieldMin)) return false;
    if (!passesMinimum(row.pysScore, filters.pysMin)) return false;
    if (redemptionFamilySet && (!row.redemptionRouteFamily || !redemptionFamilySet.has(row.redemptionRouteFamily))) return false;
    if (chainSet && !row.chains?.some((chainId) => chainSet.has(chainId))) return false;
    return true;
  });
}

/**
 * Singular deep-link aliases supported on `/screener/`.
 *
 * The screener's canonical URL contract uses plural enum-list keys (`mechanisms`,
 * `lifecycle`). Legacy inbound links may still use the shorter singular
 * `mechanism=<slug>` and singular `lifecycle=<single-status>` forms; accept them
 * and normalize them in place.
 *
 * When `mechanism` is present and `lifecycle` is unset, this also pins
 * `lifecycle=active` so deep-linked views don't surface pre-launch or frozen
 * coins by accident.
 *
 * Returns `true` when at least one alias was consumed (i.e. the URL needs to be
 * rewritten to the canonical form).
 */
export function normalizeScreenerDeepLinkAliases(params: URLSearchParams): boolean {
  let changed = false;

  const mechanismAlias = params.get("mechanism");
  if (mechanismAlias && !params.has("mechanisms")) {
    const trimmed = mechanismAlias.trim();
    if ((MECHANISM_ARCHETYPE_VALUES as readonly string[]).includes(trimmed)) {
      params.set("mechanisms", trimmed);
      changed = true;
    }
  }
  if (params.has("mechanism")) {
    params.delete("mechanism");
    changed = true;
  }

  // `inherited` is the registry's word for the `upstream` bucket.
  const blacklistable = params.get("blacklistable")?.split(",").map((value) => value.trim());
  if (blacklistable?.includes("inherited")) {
    params.set("blacklistable", [...new Set(blacklistable.map((value) => value === "inherited" ? "upstream" : value))].join(","));
    changed = true;
  }

  // Singular `lifecycle=<single-status>` is itself the canonical key
  // (the existing schema reads it as an enumList delimited by ","), so the
  // only normalization needed is the "pin lifecycle=active" default when
  // arriving via a `mechanism` deep-link without an explicit lifecycle.
  if (mechanismAlias && !params.has("lifecycle")) {
    params.set("lifecycle", "active");
    changed = true;
  }

  return changed;
}

/** Every reviewed status keeps its shared bucket; only an unreviewed coin has none. */
export function projectBlacklistable(value: BlacklistStatus | null | undefined): BlacklistableValue | null {
  return value == null ? null : resolveBlacklistStatusBucket(value);
}

const FILTER_KEYS = Object.keys(SCREENER_URL_SCHEMA) as (keyof ScreenerFilters)[];

/** A chip for each non-default bound and each selected value, including URL-only ceilings. */
export function getScreenerFilterEntries(filters: ScreenerFilters) {
  const entries: { key: keyof ScreenerFilters; value: string | number | boolean }[] = [];
  for (const key of FILTER_KEYS) {
    const selected = filters[key];
    if (typeof selected === "number" || typeof selected === "boolean") {
      if (selected !== SCREENER_FILTER_DEFAULTS[key]) entries.push({ key, value: selected });
    } else {
      for (const value of selected) entries.push({ key, value });
    }
  }
  return entries;
}

export function hasActiveFilters(filters: ScreenerFilters): boolean {
  return getScreenerFilterEntries(filters).length > 0;
}
