import type { ApiDependencyMeta, ApiMetaEnvelope } from "@pharos/contracts/api-meta";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import {
  GENIUS_REGIME_STATE,
  MICA_CLIFF_EVENT_DATE,
  isGeniusRegimeEffective,
} from "@shared/lib/compliance-regime-state";
import {
  WORKER_ACTIVE_STABLECOINS,
  WORKER_PRE_LAUNCH_STABLECOINS,
  WORKER_TRACKED_META_BY_ID,
  type WorkerRuntimeStablecoinMeta,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import type {
  ComplianceApiGeniusSchema,
  ComplianceApiMicaSchema,
  ComplianceApiRow,
  ComplianceCoinResponse,
  ComplianceListResponse,
} from "@shared/types/compliance-api";
import {
  GENIUS_AUTHORIZATION_STATUS_VALUES,
  MICA_STATUS_VALUES,
  MICA_TOKEN_TYPE_VALUES,
} from "@shared/types/compliance-vocabulary";
import type { GeniusProfile, MicaProfile } from "@shared/types/stablecoin-meta-compliance-schemas";
import type { z } from "zod";
import { addFreshnessHeaders, buildFreshnessMeta } from "../lib/api-freshness";
import { errorResponse, jsonResponse } from "../lib/api-response";

export interface RawComplianceRecord {
  id: string;
  mica?: MicaProfile;
  genius?: GeniusProfile;
}

export const COMPLIANCE_REVIEW_BUDGET_SEC = 90 * DAY_SECONDS;
const VALID_REGIMES = new Set(["mica", "genius", "all"]);
const VALID_MICA_STATUSES = new Set<string>([...MICA_STATUS_VALUES, "unreviewed"]);
const VALID_GENIUS_STATUSES = new Set<string>([...GENIUS_AUTHORIZATION_STATUS_VALUES, "unreviewed"]);
const VALID_TOKEN_TYPES = new Set<string>(MICA_TOKEN_TYPE_VALUES);

let complianceIndexPromise: Promise<{
  byId: ReadonlyMap<string, RawComplianceRecord>;
}> | null = null;

function parseIsoDateSec(isoDate: string | undefined): number | null {
  if (!isoDate) return null;
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

export async function loadComplianceIndex(): Promise<{
  byId: ReadonlyMap<string, RawComplianceRecord>;
}> {
  if (!complianceIndexPromise) {
    complianceIndexPromise = import("@shared/data/stablecoins/coins.compliance.generated.json").then((mod) => {
      const records = mod.default as RawComplianceRecord[];
      const byId = new Map<string, RawComplianceRecord>();
      for (const record of records) byId.set(record.id, record);
      return { byId };
    }).catch((error: unknown) => {
      // A failed import must not pin the rejection for the isolate's lifetime.
      complianceIndexPromise = null;
      throw error;
    });
  }
  return complianceIndexPromise;
}

export type ComplianceRegimeScope = "mica" | "genius" | "all";
export type ComplianceSingleRegime = "mica" | "genius";
export type ComplianceReviewClocks = { mica?: { reviewedAt?: string } | null; genius?: { reviewedAt?: string } | null };

export interface ComplianceRegimeClockAssessment {
  regime: ComplianceSingleRegime;
  totalRows: number;
  datedRows: number;
  undatedRows: number;
  futureDatedRows: number;
  oldestReviewedAt: string | null;
  latestReviewedAt: string | null;
  updatedAt: number | null;
  ageSeconds: number | null;
  status: "fresh" | "degraded" | "stale" | "unknown";
  reason: string | null;
  dependency: ApiDependencyMeta;
}

const KNOWN_STATUS_RANK: Readonly<Record<"fresh" | "degraded" | "stale", number>> = {
  fresh: 0,
  degraded: 1,
  stale: 2,
};

function makeComplianceAssessment(nowSec: number) {
  return {
    assessedAt: nowSec,
    freshBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC,
    degradedBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC * 2,
  };
}

/**
 * Evaluates one regime's review clock independently — MiCA never borrows GENIUS dates.
 * Any undated or future-dated row prevents a `"fresh"` verdict; when all rows are validly
 * dated and non-future, the clock binds to the oldest (`min`) review date.
 */
export function evaluateRegimeReviewClock(
  rows: readonly (ComplianceReviewClocks | undefined)[],
  regime: ComplianceSingleRegime,
  nowSec: number,
): ComplianceRegimeClockAssessment {
  let totalRows = 0;
  let datedRows = 0;
  let undatedRows = 0;
  let futureDatedRows = 0;
  let oldestSec: number | null = null;
  let latestSec: number | null = null;
  let oldestReviewedAt: string | null = null;
  let latestReviewedAt: string | null = null;

  for (const row of rows) {
    const profile = regime === "mica" ? row?.mica : row?.genius;
    if (profile == null) continue;
    totalRows += 1;
    const rawDate = profile.reviewedAt;
    const ts = parseIsoDateSec(rawDate);
    if (ts == null) {
      undatedRows += 1;
      continue;
    }
    if (ts > nowSec) {
      futureDatedRows += 1;
      undatedRows += 1;
      continue;
    }
    datedRows += 1;
    if (oldestSec == null || ts < oldestSec) {
      oldestSec = ts;
      oldestReviewedAt = rawDate ?? null;
    }
    if (latestSec == null || ts > latestSec) {
      latestSec = ts;
      latestReviewedAt = rawDate ?? null;
    }
  }

  if (totalRows === 0 || datedRows === 0 || oldestSec == null) {
    const reason = "missing-review-date";
    return {
      regime,
      totalRows,
      datedRows,
      undatedRows,
      futureDatedRows,
      oldestReviewedAt: null,
      latestReviewedAt: null,
      updatedAt: null,
      ageSeconds: null,
      status: "unknown",
      reason,
      dependency: {
        updatedAt: null,
        ageSeconds: null,
        freshBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC,
        generationId: null,
        status: "unavailable",
        reason,
      },
    };
  }

  const assessment = makeComplianceAssessment(nowSec);
  const ageFreshness = buildFreshnessMeta(oldestSec, COMPLIANCE_REVIEW_BUDGET_SEC, "compliance", assessment);
  if (undatedRows > 0) {
    const status = ageFreshness.status === "stale" ? "stale" : "degraded";
    const reason = "partial-review-dates";
    return {
      regime,
      totalRows,
      datedRows,
      undatedRows,
      futureDatedRows,
      oldestReviewedAt,
      latestReviewedAt,
      updatedAt: oldestSec,
      ageSeconds: ageFreshness.ageSeconds,
      status,
      reason,
      dependency: {
        updatedAt: oldestSec,
        ageSeconds: ageFreshness.ageSeconds,
        freshBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC,
        generationId: null,
        status,
        reason,
      },
    };
  }

  const reason = ageFreshness.status === "fresh" ? null : `${regime}-${ageFreshness.status}`;
  return {
    regime,
    totalRows,
    datedRows,
    undatedRows,
    futureDatedRows,
    oldestReviewedAt,
    latestReviewedAt,
    updatedAt: oldestSec,
    ageSeconds: ageFreshness.ageSeconds,
    status: ageFreshness.status,
    reason,
    dependency: {
      updatedAt: oldestSec,
      ageSeconds: ageFreshness.ageSeconds,
      freshBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC,
      generationId: null,
      status: ageFreshness.status,
      reason,
    },
  };
}

export function resolveMicaUpdatedAtSec(
  rows: readonly (ComplianceReviewClocks | undefined)[],
  nowSec: number,
): number | null {
  return evaluateRegimeReviewClock(rows, "mica", nowSec).updatedAt;
}

export function resolveGeniusUpdatedAtSec(
  rows: readonly (ComplianceReviewClocks | undefined)[],
  nowSec: number,
): number | null {
  return evaluateRegimeReviewClock(rows, "genius", nowSec).updatedAt;
}

/** GENIUS effectiveness is the curated release phase (one authority with the compliance page), never wall-clock. */
export function resolveGeniusRegimeEffective(): boolean {
  return isGeniusRegimeEffective(GENIUS_REGIME_STATE);
}

function buildRegimesEnvelope(micaClock: ComplianceRegimeClockAssessment) {
  return {
    mica: {
      cliffRemediationDate: MICA_CLIFF_EVENT_DATE,
      latestReviewedAt: micaClock.latestReviewedAt,
      oldestReviewedAt: micaClock.oldestReviewedAt,
      datedRows: micaClock.datedRows,
      undatedRows: micaClock.undatedRows,
    },
    genius: {
      publicLawDate: GENIUS_REGIME_STATE.publicLawDate,
      finalRulesIssuedAt: GENIUS_REGIME_STATE.finalRulesIssuedAt ?? null,
      statutoryFallbackEffectiveDate: GENIUS_REGIME_STATE.statutoryFallbackEffectiveDate,
      effectiveDate: GENIUS_REGIME_STATE.effectiveDate,
      rulemakingPhase: GENIUS_REGIME_STATE.rulemakingPhase,
      isEffective: resolveGeniusRegimeEffective(),
      sourceLabel: GENIUS_REGIME_STATE.sourceLabel,
      sourceUrl: GENIUS_REGIME_STATE.sourceUrl,
      reviewedAt: GENIUS_REGIME_STATE.reviewedAt,
    },
  };
}

function normalizeMica(mica: MicaProfile | undefined): z.output<typeof ComplianceApiMicaSchema> | null {
  if (!mica) return null;
  return {
    ...(mica.reviewedAt ? { reviewedAt: mica.reviewedAt } : {}),
    status: mica.status,
    tokenType: mica.tokenType ?? null,
    authorizationType: mica.authorizationType ?? null,
    competentAuthority: mica.competentAuthority ?? null,
    authorizedEntity: mica.authorizedEntity ?? null,
    significant: typeof mica.significant === "boolean" ? mica.significant : null,
    references: mica.references ?? [],
  };
}

function normalizeGenius(genius: GeniusProfile | undefined): z.output<typeof ComplianceApiGeniusSchema> | null {
  if (!genius) return null;
  return {
    applicability: genius.applicability,
    authorizationStatus: genius.authorizationStatus,
    issuerPathway: genius.issuerPathway,
    issuerEntity: genius.issuerEntity ?? null,
    issuerDomicile: genius.issuerDomicile ?? null,
    licensingRegulator: genius.licensingRegulator ?? null,
    primaryFederalRegulator: genius.primaryFederalRegulator ?? null,
    stateRegulator: genius.stateRegulator ?? null,
    foreignExceptionStatus: genius.foreignExceptionStatus ?? null,
    enforcementStatus: genius.enforcementStatus ?? null,
    daspOfferSaleStatus: genius.daspOfferSaleStatus ?? null,
    reserveDisclosurePresent: typeof genius.reserveDisclosurePresent === "boolean" ? genius.reserveDisclosurePresent : null,
    reserveDisclosureUrl: genius.reserveDisclosureUrl ?? null,
    redemptionPolicyPresent: typeof genius.redemptionPolicyPresent === "boolean" ? genius.redemptionPolicyPresent : null,
    monthlyAttestationPresent: typeof genius.monthlyAttestationPresent === "boolean" ? genius.monthlyAttestationPresent : null,
    notes: genius.notes ?? null,
    references: (genius.references ?? []).map((ref) => ({
      label: ref.label,
      url: ref.url,
      sourceKind: ref.sourceKind,
      ...(ref.sourceDate ? { sourceDate: ref.sourceDate } : {}),
      ...(ref.accessedAt ? { accessedAt: ref.accessedAt } : {}),
    })),
    reviewer: genius.reviewer,
    reviewedAt: genius.reviewedAt,
  };
}

function buildComplianceRow(
  meta: WorkerRuntimeStablecoinMeta,
  record: RawComplianceRecord | undefined,
): ComplianceApiRow {
  const mica = normalizeMica(record?.mica);
  const genius = normalizeGenius(record?.genius);
  return {
    id: meta.id,
    symbol: meta.symbol,
    name: meta.name,
    status: meta.status ?? "active",
    pegCurrency: meta.pegCurrency,
    governance: meta.governance,
    backing: meta.flags.backing ?? null,
    navToken: meta.flags.navToken === true,
    yieldBearing: meta.flags.yieldBearing === true,
    mica,
    micaUnavailableReason: mica ? null : "not-reviewed",
    genius,
    geniusUnavailableReason: genius ? null : "not-reviewed",
  };
}

export function buildComplianceFreshness(
  rows: readonly (ComplianceReviewClocks | undefined)[],
  nowSec: number,
  scope: ComplianceRegimeScope = "all",
): {
  meta: ApiMetaEnvelope;
  headers: Record<string, string>;
  micaClock: ComplianceRegimeClockAssessment;
  geniusClock: ComplianceRegimeClockAssessment;
  reason: string | null;
} {
  const micaClock = evaluateRegimeReviewClock(rows, "mica", nowSec);
  const geniusClock = evaluateRegimeReviewClock(rows, "genius", nowSec);
  const dependencies: Record<string, ApiDependencyMeta> = {
    mica: micaClock.dependency,
    genius: geniusClock.dependency,
  };
  const assessment = makeComplianceAssessment(nowSec);
  const activeClocks = scope === "mica"
    ? [micaClock]
    : scope === "genius"
      ? [geniusClock]
      : [micaClock, geniusClock].filter((clock) => clock.totalRows > 0);

  if (activeClocks.length === 0 || activeClocks.some((clock) => clock.status === "unknown")) {
    const reason = "missing-review-date";
    return {
      meta: {
        updatedAt: null,
        ageSeconds: null,
        status: "unknown" as const,
        reason,
        ...assessment,
        dependencies,
      },
      headers: {
        "Cache-Control": CACHE_PROFILES.noStore,
        "X-Data-Updated-At": "unknown",
        "X-Data-Age": "unavailable",
        "X-Data-Freshness": "unknown",
        "X-Data-Freshness-Reason": reason,
        "X-Data-Freshness-Budget": String(COMPLIANCE_REVIEW_BUDGET_SEC),
      },
      micaClock,
      geniusClock,
      reason,
    };
  }

  const bindingUpdatedAt = Math.min(...activeClocks.map((clock) => clock.updatedAt as number));
  const baseMeta = buildFreshnessMeta(bindingUpdatedAt, COMPLIANCE_REVIEW_BUDGET_SEC, "compliance", assessment);
  const partialRegimes = activeClocks
    .filter((clock) => clock.reason === "partial-review-dates")
    .map((clock) => clock.regime);
  const hasPartialDates = partialRegimes.length > 0;

  let worstStatus: "fresh" | "degraded" | "stale" = baseMeta.status;
  for (const clock of activeClocks) {
    if (clock.status !== "unknown" && KNOWN_STATUS_RANK[clock.status] > KNOWN_STATUS_RANK[worstStatus]) {
      worstStatus = clock.status;
    }
  }

  const headerReason = hasPartialDates ? "partial-review-dates" : null;
  const warning = hasPartialDates
    ? `Partial review dates in ${partialRegimes.join(", ")}: undated or future-dated rows present`
    : null;
  const meta: ApiMetaEnvelope = {
    ...baseMeta,
    status: worstStatus,
    ...(warning ? { warning } : {}),
    dependencies,
  };
  const headers = addFreshnessHeaders(
    {
      "Cache-Control": worstStatus === "fresh" ? CACHE_PROFILES.slow : CACHE_PROFILES.noStore,
      ...(worstStatus !== "fresh" ? { "X-Data-Freshness": worstStatus } : {}),
      ...(headerReason ? { "X-Data-Freshness-Reason": headerReason } : {}),
      ...(warning ? { Warning: `199 - "${warning}"` } : {}),
    },
    bindingUpdatedAt,
    COMPLIANCE_REVIEW_BUDGET_SEC,
    assessment,
  );
  const reason = headerReason ?? (worstStatus === "fresh" ? null : `compliance-${worstStatus}`);
  return { meta, headers, micaClock, geniusClock, reason };
}

/** Single-dependency view of split MiCA + GENIUS compliance clocks for `/api/risk-check`. */
export function evaluateComplianceDependency(
  rows: readonly (ComplianceReviewClocks | undefined)[],
  nowSec: number,
): ApiDependencyMeta {
  const { meta, reason } = buildComplianceFreshness(rows, nowSec, "all");
  if (meta.status === "unknown") {
    return {
      updatedAt: null,
      ageSeconds: null,
      freshBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC,
      generationId: null,
      status: "unavailable",
      reason: reason ?? "missing-review-date",
    };
  }
  return {
    updatedAt: meta.updatedAt ?? null,
    ageSeconds: meta.ageSeconds ?? null,
    freshBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC,
    generationId: null,
    status: meta.status,
    reason,
  };
}

export async function handleCompliance(url: URL): Promise<Response> {
  const regime = url.searchParams.get("regime")?.trim().toLowerCase() || null;
  if (regime && !VALID_REGIMES.has(regime)) {
    return errorResponse(400, "Invalid regime filter; expected mica, genius, or all");
  }

  const micaStatus = url.searchParams.get("micaStatus")?.trim().toLowerCase() || null;
  if (micaStatus && !VALID_MICA_STATUSES.has(micaStatus)) {
    return errorResponse(400, `Invalid micaStatus filter: ${micaStatus}`);
  }

  const geniusStatus = url.searchParams.get("geniusStatus")?.trim().toLowerCase() || null;
  if (geniusStatus && !VALID_GENIUS_STATUSES.has(geniusStatus)) {
    return errorResponse(400, `Invalid geniusStatus filter: ${geniusStatus}`);
  }

  const rawTokenType = url.searchParams.get("tokenType")?.trim().toUpperCase() || null;
  if (rawTokenType && !VALID_TOKEN_TYPES.has(rawTokenType)) {
    return errorResponse(400, "Invalid tokenType filter; expected EMT or ART");
  }

  const peg = url.searchParams.get("peg")?.trim().toUpperCase() || null;

  const rawIncludePreLaunch = url.searchParams.get("includePreLaunch")?.trim().toLowerCase() || null;
  if (rawIncludePreLaunch && rawIncludePreLaunch !== "true" && rawIncludePreLaunch !== "false") {
    return errorResponse(400, "Invalid includePreLaunch parameter; expected true or false");
  }
  const includePreLaunch = rawIncludePreLaunch === "true";

  const { byId } = await loadComplianceIndex();
  const nowSec = Math.floor(Date.now() / 1000);

  const universe: readonly WorkerRuntimeStablecoinMeta[] = includePreLaunch
    ? [...WORKER_ACTIVE_STABLECOINS, ...WORKER_PRE_LAUNCH_STABLECOINS]
    : WORKER_ACTIVE_STABLECOINS;

  const coins: ComplianceApiRow[] = [];
  let assessedCoins = 0;
  let micaAssessed = 0;
  let geniusAssessed = 0;

  for (const coinMeta of universe) {
    if (peg && coinMeta.pegCurrency.toUpperCase() !== peg) continue;
    const row = buildComplianceRow(coinMeta, byId.get(coinMeta.id));
    if (regime === "mica" && row.mica == null) continue;
    if (regime === "genius" && row.genius == null) continue;
    if (micaStatus === "unreviewed" && row.mica != null) continue;
    if (micaStatus && micaStatus !== "unreviewed" && row.mica?.status !== micaStatus) continue;
    if (geniusStatus === "unreviewed" && row.genius != null) continue;
    if (geniusStatus && geniusStatus !== "unreviewed" && row.genius?.authorizationStatus !== geniusStatus) continue;
    if (rawTokenType && row.mica?.tokenType !== rawTokenType) continue;

    if (row.mica != null) micaAssessed += 1;
    if (row.genius != null) geniusAssessed += 1;
    if (row.mica != null || row.genius != null) assessedCoins += 1;
    coins.push(row);
  }

  const scope: ComplianceRegimeScope = regime === "mica" || regime === "genius" ? regime : "all";
  const { meta, headers, micaClock } = buildComplianceFreshness(coins, nowSec, scope);
  const body: ComplianceListResponse = {
    schemaVersion: 1,
    regimes: buildRegimesEnvelope(micaClock),
    summary: {
      totalCoins: coins.length,
      assessedCoins,
      unassessedCoins: coins.length - assessedCoins,
      micaAssessed,
      geniusAssessed,
    },
    coins,
    _meta: meta,
  };
  return jsonResponse(body, { headers });
}

export async function handleComplianceCoin(canonicalId: string): Promise<Response> {
  const coinMeta = WORKER_TRACKED_META_BY_ID.get(canonicalId);
  if (!coinMeta) {
    return errorResponse(404, `Unknown stablecoin: ${canonicalId}`);
  }
  const { byId } = await loadComplianceIndex();
  const nowSec = Math.floor(Date.now() / 1000);

  const coin = buildComplianceRow(coinMeta, byId.get(canonicalId));
  const { meta, headers, micaClock } = buildComplianceFreshness([coin], nowSec, "all");
  const body: ComplianceCoinResponse = {
    schemaVersion: 1,
    regimes: buildRegimesEnvelope(micaClock),
    coin,
    _meta: meta,
  };
  return jsonResponse(body, { headers });
}
