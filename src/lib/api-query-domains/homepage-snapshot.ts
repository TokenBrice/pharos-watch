import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import type { SchemaLike, SchemaLikeResult } from "@shared/lib/schema-like";
import { isFiniteNumber, isRecord } from "@shared/lib/type-guards";
import type {
  HomepageHeroCohort,
  HomepageHeroSnapshot,
  HomepageLaneMeta,
  HomepagePulse,
  HomepageSnapshot,
} from "@shared/types/homepage";
import { PSI_CONDITION_BAND_VALUES, type PsiConditionBand } from "@shared/types/stability-constants";
import { defineApiQuery } from "@/lib/api-query-contract";
import { CRON_15MIN } from "@/lib/cron-intervals";

type KnownFreshnessStatus = Extract<HomepageLaneMeta, { updatedAt: number }>["status"];
type LeadEvidence = NonNullable<NonNullable<HomepagePulse["activeDepegs"]>["lead"]>["evidence"];
type FreezableCoverage = HomepagePulse["freezable"]["coverage"];

const PSI_BANDS: ReadonlySet<string> = new Set<PsiConditionBand>(PSI_CONDITION_BAND_VALUES);
const FRESHNESS_STATUS_MAP: Record<KnownFreshnessStatus, true> = {
  fresh: true,
  degraded: true,
  stale: true,
};
const LEAD_EVIDENCE_MAP: Record<LeadEvidence, true> = {
  outside: true,
  inside: true,
  unconfirmed: true,
};
const FREEZABLE_COVERAGE_MAP: Record<FreezableCoverage, true> = {
  complete: true,
  partial: true,
  unavailable: true,
};

function isKnownFreshnessStatus(value: unknown): value is KnownFreshnessStatus {
  return typeof value === "string" && Object.hasOwn(FRESHNESS_STATUS_MAP, value);
}

function isPsiBand(value: unknown): value is PsiConditionBand {
  return typeof value === "string" && PSI_BANDS.has(value);
}

function isLeadEvidence(value: unknown): value is LeadEvidence {
  return typeof value === "string" && Object.hasOwn(LEAD_EVIDENCE_MAP, value);
}

function isFreezableCoverage(value: unknown): value is FreezableCoverage {
  return typeof value === "string" && Object.hasOwn(FREEZABLE_COVERAGE_MAP, value);
}

function invalid(path: readonly PropertyKey[], message: string): SchemaLikeResult<HomepageSnapshot> {
  return { success: false, error: { issues: [{ path, message }] } };
}

function isNonNegFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNullableNonNegFinite(value: unknown): value is number | null {
  return value === null || isNonNegFinite(value);
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPosSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isOptionalNonNegSafeInt(value: unknown): value is number | undefined {
  return value === undefined || isNonNegSafeInt(value);
}

function isOptionalNullableNonNegSafeInt(value: unknown): value is number | null | undefined {
  return value === undefined || value === null || isNonNegSafeInt(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

type ParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; path: readonly PropertyKey[]; message: string };

function parseLaneMeta(value: unknown, path: readonly PropertyKey[]): ParseResult<HomepageLaneMeta> {
  if (!isRecord(value)) return { ok: false, path, message: "Expected object" };
  if (!isFiniteNumber(value.assessedAt)) return { ok: false, path: [...path, "assessedAt"], message: "Expected finite number" };
  if (!isNonNegFinite(value.freshBudgetSec)) return { ok: false, path: [...path, "freshBudgetSec"], message: "Expected non-negative number" };
  if (!isNonNegFinite(value.degradedBudgetSec)) return { ok: false, path: [...path, "degradedBudgetSec"], message: "Expected non-negative number" };
  if (typeof value.source !== "string") return { ok: false, path: [...path, "source"], message: "Expected string" };
  if (!isNullableString(value.reason)) return { ok: false, path: [...path, "reason"], message: "Expected string or null" };
  if (!isNullableString(value.warning)) return { ok: false, path: [...path, "warning"], message: "Expected string or null" };

  if (isNonNegFinite(value.updatedAt) && isNonNegFinite(value.ageSeconds) && isKnownFreshnessStatus(value.status)) {
    if (value.status !== "fresh" && !value.reason) {
      return { ok: false, path: [...path, "reason"], message: "Non-fresh lanes require a reason" };
    }
    return {
      ok: true,
      data: {
        assessedAt: value.assessedAt,
        freshBudgetSec: value.freshBudgetSec,
        degradedBudgetSec: value.degradedBudgetSec,
        source: value.source,
        reason: value.reason,
        warning: value.warning,
        updatedAt: value.updatedAt,
        ageSeconds: value.ageSeconds,
        status: value.status,
      },
    };
  }

  if (
    value.updatedAt === null
    && value.ageSeconds === null
    && (value.status === "stale" || value.status === "unknown")
    && typeof value.reason === "string"
  ) {
    if (!value.reason) {
      return { ok: false, path: [...path, "reason"], message: "Non-fresh lanes require a reason" };
    }
    return {
      ok: true,
      data: {
        assessedAt: value.assessedAt,
        freshBudgetSec: value.freshBudgetSec,
        degradedBudgetSec: value.degradedBudgetSec,
        source: value.source,
        reason: value.reason,
        warning: value.warning,
        updatedAt: null,
        ageSeconds: null,
        status: value.status,
      },
    };
  }

  return { ok: false, path, message: "Invalid lane freshness metadata" };
}

function parseCohort(value: unknown, path: readonly PropertyKey[]): ParseResult<HomepageHeroCohort> {
  if (!isRecord(value)) return { ok: false, path, message: "Expected object" };
  if (!isFiniteNumber(value.ts)) return { ok: false, path: [...path, "ts"], message: "Expected finite number" };
  if (!isNullableNonNegFinite(value.usdt)) return { ok: false, path: [...path, "usdt"], message: "Expected non-negative finite number or null" };
  if (!isNullableNonNegFinite(value.usdc)) return { ok: false, path: [...path, "usdc"], message: "Expected non-negative finite number or null" };
  if (!isNullableNonNegFinite(value.sky)) return { ok: false, path: [...path, "sky"], message: "Expected non-negative finite number or null" };
  if (!isNullableNonNegFinite(value.others)) return { ok: false, path: [...path, "others"], message: "Expected non-negative finite number or null" };
  if (!isNullableNonNegFinite(value.nonUsd)) return { ok: false, path: [...path, "nonUsd"], message: "Expected non-negative finite number or null" };
  if (!isNullableNonNegFinite(value.total)) return { ok: false, path: [...path, "total"], message: "Expected non-negative finite number or null" };
  return {
    ok: true,
    data: {
      ts: value.ts,
      usdt: value.usdt,
      usdc: value.usdc,
      sky: value.sky,
      others: value.others,
      nonUsd: value.nonUsd,
      total: value.total,
    },
  };
}

function parseMarketData(value: unknown): ParseResult<Omit<HomepageHeroSnapshot, "history"> | null> {
  if (value === null) return { ok: true, data: null };
  if (!isRecord(value)) return { ok: false, path: ["market", "data"], message: "Expected object or null" };
  if (!isNullableString(value.asOfISO)) return { ok: false, path: ["market", "data", "asOfISO"], message: "Expected string or null" };
  if (!isNullableNonNegFinite(value.totalUsd)) return { ok: false, path: ["market", "data", "totalUsd"], message: "Expected non-negative finite number or null" };
  if (!isNullableNonNegFinite(value.nonUsdUsd)) return { ok: false, path: ["market", "data", "nonUsdUsd"], message: "Expected non-negative finite number or null" };
  if (!isNullableNonNegFinite(value.nonUsdShare)) return { ok: false, path: ["market", "data", "nonUsdShare"], message: "Expected non-negative finite number or null" };
  if (!isNonNegSafeInt(value.supplyUnavailableCount)) return { ok: false, path: ["market", "data", "supplyUnavailableCount"], message: "Expected non-negative integer" };
  if (!isNonNegSafeInt(value.supplyObservedCount)) return { ok: false, path: ["market", "data", "supplyObservedCount"], message: "Expected non-negative integer" };
  if (!isNonNegSafeInt(value.supplyExpectedCount)) return { ok: false, path: ["market", "data", "supplyExpectedCount"], message: "Expected non-negative integer" };
  if (!isNonNegSafeInt(value.supplyMissingCount)) return { ok: false, path: ["market", "data", "supplyMissingCount"], message: "Expected non-negative integer" };
  if (!isOptionalNonNegSafeInt(value.supplyPartialCount)) return { ok: false, path: ["market", "data", "supplyPartialCount"], message: "Expected non-negative integer" };
  if (!isOptionalNonNegSafeInt(value.supplyCoverageUnknownCount)) {
    return { ok: false, path: ["market", "data", "supplyCoverageUnknownCount"], message: "Expected non-negative integer" };
  }
  const cohort = parseCohort(value.cohort, ["market", "data", "cohort"]);
  if (!cohort.ok) return cohort;
  const projected: Omit<HomepageHeroSnapshot, "history"> = {
    asOfISO: value.asOfISO,
    totalUsd: value.totalUsd,
    nonUsdUsd: value.nonUsdUsd,
    nonUsdShare: value.nonUsdShare,
    supplyUnavailableCount: value.supplyUnavailableCount,
    supplyObservedCount: value.supplyObservedCount,
    supplyExpectedCount: value.supplyExpectedCount,
    supplyMissingCount: value.supplyMissingCount,
    cohort: cohort.data,
    ...(value.supplyPartialCount !== undefined ? { supplyPartialCount: value.supplyPartialCount } : {}),
    ...(value.supplyCoverageUnknownCount !== undefined ? { supplyCoverageUnknownCount: value.supplyCoverageUnknownCount } : {}),
  };
  return { ok: true, data: projected };
}

function parsePulse(value: unknown): ParseResult<HomepagePulse | undefined> {
  if (value === undefined) return { ok: true, data: undefined };
  if (!isRecord(value)) return { ok: false, path: ["pulse"], message: "Expected object" };
  if (!isOptionalNonNegSafeInt(value.observedAtSec)) return { ok: false, path: ["pulse", "observedAtSec"], message: "Expected non-negative integer" };
  if (!isOptionalNullableNonNegSafeInt(value.nextExpiryAtMs)) return { ok: false, path: ["pulse", "nextExpiryAtMs"], message: "Expected non-negative integer or null" };

  let activeDepegs: HomepagePulse["activeDepegs"] = null;
  if (value.activeDepegs !== null) {
    if (!isRecord(value.activeDepegs)) return { ok: false, path: ["pulse", "activeDepegs"], message: "Expected object or null" };
    const ad = value.activeDepegs;
    if (!isNonNegSafeInt(ad.activeCount)) return { ok: false, path: ["pulse", "activeDepegs", "activeCount"], message: "Expected non-negative integer" };
    if (typeof ad.hasLongRunning !== "boolean") return { ok: false, path: ["pulse", "activeDepegs", "hasLongRunning"], message: "Expected boolean" };
    if (ad.recentCount !== null && !isNonNegSafeInt(ad.recentCount)) {
      return { ok: false, path: ["pulse", "activeDepegs", "recentCount"], message: "Expected non-negative integer or null" };
    }
    if (typeof ad.hasOpenIncidents !== "boolean") return { ok: false, path: ["pulse", "activeDepegs", "hasOpenIncidents"], message: "Expected boolean" };
    if (!isOptionalNonNegSafeInt(ad.observedAtSec)) return { ok: false, path: ["pulse", "activeDepegs", "observedAtSec"], message: "Expected non-negative integer" };
    if (!isOptionalNullableNonNegSafeInt(ad.horizonExpiryAtMs)) {
      return { ok: false, path: ["pulse", "activeDepegs", "horizonExpiryAtMs"], message: "Expected non-negative integer or null" };
    }
    let lead: NonNullable<HomepagePulse["activeDepegs"]>["lead"] = null;
    if (ad.lead !== null) {
      if (!isRecord(ad.lead)) return { ok: false, path: ["pulse", "activeDepegs", "lead"], message: "Expected object or null" };
      if (typeof ad.lead.symbol !== "string") return { ok: false, path: ["pulse", "activeDepegs", "lead", "symbol"], message: "Expected string" };
      if (typeof ad.lead.pegCurrency !== "string") return { ok: false, path: ["pulse", "activeDepegs", "lead", "pegCurrency"], message: "Expected string" };
      if (ad.lead.bps !== null && !isFiniteNumber(ad.lead.bps)) {
        return { ok: false, path: ["pulse", "activeDepegs", "lead", "bps"], message: "Expected finite number or null" };
      }
      if (!isNullableString(ad.lead.referenceNote)) {
        return { ok: false, path: ["pulse", "activeDepegs", "lead", "referenceNote"], message: "Expected string or null" };
      }
      if (!isLeadEvidence(ad.lead.evidence)) {
        return { ok: false, path: ["pulse", "activeDepegs", "lead", "evidence"], message: "Invalid evidence value" };
      }
      if (typeof ad.lead.isLongRunning !== "boolean") {
        return { ok: false, path: ["pulse", "activeDepegs", "lead", "isLongRunning"], message: "Expected boolean" };
      }
      if (!isOptionalNullableNonNegSafeInt(ad.lead.referenceExpiryAtMs)) {
        return { ok: false, path: ["pulse", "activeDepegs", "lead", "referenceExpiryAtMs"], message: "Expected non-negative integer or null" };
      }
      if (!isOptionalNullableNonNegSafeInt(ad.lead.evidenceExpiryAtMs)) {
        return { ok: false, path: ["pulse", "activeDepegs", "lead", "evidenceExpiryAtMs"], message: "Expected non-negative integer or null" };
      }
      lead = {
        symbol: ad.lead.symbol,
        pegCurrency: ad.lead.pegCurrency,
        bps: ad.lead.bps,
        referenceNote: ad.lead.referenceNote,
        evidence: ad.lead.evidence,
        isLongRunning: ad.lead.isLongRunning,
        ...(ad.lead.referenceExpiryAtMs !== undefined ? { referenceExpiryAtMs: ad.lead.referenceExpiryAtMs } : {}),
        ...(ad.lead.evidenceExpiryAtMs !== undefined ? { evidenceExpiryAtMs: ad.lead.evidenceExpiryAtMs } : {}),
      };
    }
    activeDepegs = {
      activeCount: ad.activeCount,
      hasLongRunning: ad.hasLongRunning,
      recentCount: ad.recentCount,
      hasOpenIncidents: ad.hasOpenIncidents,
      lead,
      ...(ad.observedAtSec !== undefined ? { observedAtSec: ad.observedAtSec } : {}),
      ...(ad.horizonExpiryAtMs !== undefined ? { horizonExpiryAtMs: ad.horizonExpiryAtMs } : {}),
    };
  }

  let pegHealth: HomepagePulse["pegHealth"] = null;
  if (value.pegHealth !== null) {
    if (!isRecord(value.pegHealth)) return { ok: false, path: ["pulse", "pegHealth"], message: "Expected object or null" };
    const ph = value.pegHealth;
    if (!isNonNegSafeInt(ph.coinsAtPeg)) return { ok: false, path: ["pulse", "pegHealth", "coinsAtPeg"], message: "Expected non-negative integer" };
    if (!isNonNegSafeInt(ph.totalTracked)) return { ok: false, path: ["pulse", "pegHealth", "totalTracked"], message: "Expected non-negative integer" };
    if (ph.medianDeviationBps !== null && !isFiniteNumber(ph.medianDeviationBps)) {
      return { ok: false, path: ["pulse", "pegHealth", "medianDeviationBps"], message: "Expected finite number or null" };
    }
    if (!isRecord(ph.buckets)) return { ok: false, path: ["pulse", "pegHealth", "buckets"], message: "Expected object" };
    if (!isNonNegSafeInt(ph.buckets.healthy)) return { ok: false, path: ["pulse", "pegHealth", "buckets", "healthy"], message: "Expected non-negative integer" };
    if (!isNonNegSafeInt(ph.buckets.mild)) return { ok: false, path: ["pulse", "pegHealth", "buckets", "mild"], message: "Expected non-negative integer" };
    if (!isNonNegSafeInt(ph.buckets.moderate)) return { ok: false, path: ["pulse", "pegHealth", "buckets", "moderate"], message: "Expected non-negative integer" };
    if (!isNonNegSafeInt(ph.buckets.severe)) return { ok: false, path: ["pulse", "pegHealth", "buckets", "severe"], message: "Expected non-negative integer" };
    if (!isOptionalNullableNonNegSafeInt(ph.referenceExpiryAtMs)) {
      return { ok: false, path: ["pulse", "pegHealth", "referenceExpiryAtMs"], message: "Expected non-negative integer or null" };
    }
    pegHealth = {
      coinsAtPeg: ph.coinsAtPeg,
      totalTracked: ph.totalTracked,
      medianDeviationBps: ph.medianDeviationBps,
      buckets: {
        healthy: ph.buckets.healthy,
        mild: ph.buckets.mild,
        moderate: ph.buckets.moderate,
        severe: ph.buckets.severe,
      },
      ...(ph.referenceExpiryAtMs !== undefined ? { referenceExpiryAtMs: ph.referenceExpiryAtMs } : {}),
    };
  }

  if (!isRecord(value.mintBurn)) return { ok: false, path: ["pulse", "mintBurn"], message: "Expected object" };
  const mintBurnMeta = parseLaneMeta(value.mintBurn.meta, ["pulse", "mintBurn", "meta"]);
  if (!mintBurnMeta.ok) return mintBurnMeta;
  let mintBurnData: HomepagePulse["mintBurn"]["data"] = null;
  if (value.mintBurn.data !== null) {
    if (!isRecord(value.mintBurn.data)) return { ok: false, path: ["pulse", "mintBurn", "data"], message: "Expected object or null" };
    const mb = value.mintBurn.data;
    if (!isNullableString(mb.band)) return { ok: false, path: ["pulse", "mintBurn", "data", "band"], message: "Expected string or null" };
    if (mb.netFlow24hUsd !== null && !isFiniteNumber(mb.netFlow24hUsd)) {
      return { ok: false, path: ["pulse", "mintBurn", "data", "netFlow24hUsd"], message: "Expected finite number or null" };
    }
    let netFlow24hSubtotal: NonNullable<HomepagePulse["mintBurn"]["data"]>["netFlow24hSubtotal"];
    if (mb.netFlow24hSubtotal === null) {
      netFlow24hSubtotal = null;
    } else if (mb.netFlow24hSubtotal !== undefined) {
      if (!isRecord(mb.netFlow24hSubtotal)) return { ok: false, path: ["pulse", "mintBurn", "data", "netFlow24hSubtotal"], message: "Expected object" };
      const sub = mb.netFlow24hSubtotal;
      if (!isFiniteNumber(sub.valueUsd)) return { ok: false, path: ["pulse", "mintBurn", "data", "netFlow24hSubtotal", "valueUsd"], message: "Expected finite number" };
      if (!isNonNegSafeInt(sub.included)) return { ok: false, path: ["pulse", "mintBurn", "data", "netFlow24hSubtotal", "included"], message: "Expected non-negative integer" };
      if (!isPosSafeInt(sub.total)) return { ok: false, path: ["pulse", "mintBurn", "data", "netFlow24hSubtotal", "total"], message: "Expected positive integer" };
      if (sub.coverageUnknown !== undefined && typeof sub.coverageUnknown !== "boolean") {
        return { ok: false, path: ["pulse", "mintBurn", "data", "netFlow24hSubtotal", "coverageUnknown"], message: "Expected boolean" };
      }
      netFlow24hSubtotal = {
        valueUsd: sub.valueUsd,
        included: sub.included,
        total: sub.total,
        ...(sub.coverageUnknown !== undefined ? { coverageUnknown: sub.coverageUnknown } : {}),
      };
    }
    if (mb.has24hActivity !== null && typeof mb.has24hActivity !== "boolean") {
      return { ok: false, path: ["pulse", "mintBurn", "data", "has24hActivity"], message: "Expected boolean or null" };
    }
    mintBurnData = {
      band: mb.band,
      netFlow24hUsd: mb.netFlow24hUsd,
      has24hActivity: mb.has24hActivity,
      ...(mb.netFlow24hSubtotal !== undefined ? { netFlow24hSubtotal } : {}),
    };
  } else if (!mintBurnMeta.data.reason) {
    return { ok: false, path: ["pulse", "mintBurn"], message: "Unavailable lanes require a reason" };
  }

  let supplyMoves: HomepagePulse["supplyMoves"] = null;
  if (value.supplyMoves !== null) {
    if (!isRecord(value.supplyMoves)) return { ok: false, path: ["pulse", "supplyMoves"], message: "Expected object or null" };
    const sm = value.supplyMoves;
    if (typeof sm.evaluated !== "boolean") return { ok: false, path: ["pulse", "supplyMoves", "evaluated"], message: "Expected boolean" };
    if (!isNonNegSafeInt(sm.upCount)) return { ok: false, path: ["pulse", "supplyMoves", "upCount"], message: "Expected non-negative integer" };
    if (!isNonNegSafeInt(sm.downCount)) return { ok: false, path: ["pulse", "supplyMoves", "downCount"], message: "Expected non-negative integer" };
    let peak: NonNullable<HomepagePulse["supplyMoves"]>["peak"] = null;
    if (sm.peak !== null) {
      if (!isRecord(sm.peak)) return { ok: false, path: ["pulse", "supplyMoves", "peak"], message: "Expected object or null" };
      if (typeof sm.peak.symbol !== "string") return { ok: false, path: ["pulse", "supplyMoves", "peak", "symbol"], message: "Expected string" };
      if (!isFiniteNumber(sm.peak.pctChange)) return { ok: false, path: ["pulse", "supplyMoves", "peak", "pctChange"], message: "Expected finite number" };
      peak = { symbol: sm.peak.symbol, pctChange: sm.peak.pctChange };
    }
    supplyMoves = {
      evaluated: sm.evaluated,
      upCount: sm.upCount,
      downCount: sm.downCount,
      peak,
    };
  }

  if (!isRecord(value.freezable)) return { ok: false, path: ["pulse", "freezable"], message: "Expected object" };
  const fr = value.freezable;
  if (!isNullableNonNegFinite(fr.freezableShare)) return { ok: false, path: ["pulse", "freezable", "freezableShare"], message: "Expected non-negative finite number or null" };
  if (!isFreezableCoverage(fr.coverage)) return { ok: false, path: ["pulse", "freezable", "coverage"], message: "Invalid coverage value" };
  if (fr.freezeCount24h !== null && !isNonNegSafeInt(fr.freezeCount24h)) {
    return { ok: false, path: ["pulse", "freezable", "freezeCount24h"], message: "Expected non-negative integer or null" };
  }
  const blacklistMeta = parseLaneMeta(fr.blacklistMeta, ["pulse", "freezable", "blacklistMeta"]);
  if (!blacklistMeta.ok) return blacklistMeta;
  if (fr.freezeCount24h === null && !blacklistMeta.data.reason) {
    return { ok: false, path: ["pulse", "freezable"], message: "Unavailable lanes require a reason" };
  }

  return {
    ok: true,
    data: {
      ...(value.observedAtSec !== undefined ? { observedAtSec: value.observedAtSec } : {}),
      ...(value.nextExpiryAtMs !== undefined ? { nextExpiryAtMs: value.nextExpiryAtMs } : {}),
      activeDepegs,
      pegHealth,
      mintBurn: { data: mintBurnData, meta: mintBurnMeta.data },
      supplyMoves,
      freezable: {
        freezableShare: fr.freezableShare,
        coverage: fr.coverage,
        freezeCount24h: fr.freezeCount24h,
        blacklistMeta: blacklistMeta.data,
      },
    },
  };
}

/**
 * TopNav and MobileBottomNav query `/api/homepage-snapshot` from the global
 * shell on every route. Validate and project the declared `HomepageSnapshot`
 * contract (mirroring Zod's key stripping) without pulling Zod into non-Zod
 * static routes, following `stability-light.ts` and `api-meta-light.ts`.
 */
export const HomepageSnapshotLightSchema: SchemaLike<HomepageSnapshot> = {
  safeParse(value) {
    if (!isRecord(value)) return invalid([], "Expected object");

    if (!isRecord(value.market)) return invalid(["market"], "Expected object");
    const marketMeta = parseLaneMeta(value.market.meta, ["market", "meta"]);
    if (!marketMeta.ok) return invalid(marketMeta.path, marketMeta.message);
    const marketData = parseMarketData(value.market.data);
    if (!marketData.ok) return invalid(marketData.path, marketData.message);
    if (marketData.data === null && !marketMeta.data.reason) return invalid(["market"], "Unavailable lanes require a reason");

    if (!isRecord(value.psi)) return invalid(["psi"], "Expected object");
    const psiMeta = parseLaneMeta(value.psi.meta, ["psi", "meta"]);
    if (!psiMeta.ok) return invalid(psiMeta.path, psiMeta.message);
    let psiData: HomepageSnapshot["psi"]["data"] = null;
    if (value.psi.data !== null) {
      if (!isRecord(value.psi.data)) return invalid(["psi", "data"], "Expected object or null");
      if (!isFiniteNumber(value.psi.data.score)) return invalid(["psi", "data", "score"], "Expected finite number");
      if (!isPsiBand(value.psi.data.band)) return invalid(["psi", "data", "band"], "Invalid PSI band");
      if (!isNonNegFinite(value.psi.data.computedAt)) return invalid(["psi", "data", "computedAt"], "Expected non-negative finite number");
      psiData = {
        score: value.psi.data.score,
        band: value.psi.data.band,
        computedAt: value.psi.data.computedAt,
      };
    } else if (!psiMeta.data.reason) {
      return invalid(["psi"], "Unavailable lanes require a reason");
    }

    if (!isRecord(value.incidents)) return invalid(["incidents"], "Expected object");
    const incidentsMeta = parseLaneMeta(value.incidents.meta, ["incidents", "meta"]);
    if (!incidentsMeta.ok) return invalid(incidentsMeta.path, incidentsMeta.message);
    let incidentsData: HomepageSnapshot["incidents"]["data"] = null;
    if (value.incidents.data !== null) {
      if (!isRecord(value.incidents.data)) return invalid(["incidents", "data"], "Expected object or null");
      if (!isNonNegSafeInt(value.incidents.data.activeDepegCount)) {
        return invalid(["incidents", "data", "activeDepegCount"], "Expected non-negative integer");
      }
      if (!isOptionalNonNegSafeInt(value.incidents.data.recentActiveDepegCount)) {
        return invalid(["incidents", "data", "recentActiveDepegCount"], "Expected non-negative integer");
      }
      if (!isOptionalNonNegSafeInt(value.incidents.data.longRunningActiveDepegCount)) {
        return invalid(["incidents", "data", "longRunningActiveDepegCount"], "Expected non-negative integer");
      }
      incidentsData = {
        activeDepegCount: value.incidents.data.activeDepegCount,
        ...(value.incidents.data.recentActiveDepegCount !== undefined
          ? { recentActiveDepegCount: value.incidents.data.recentActiveDepegCount }
          : {}),
        ...(value.incidents.data.longRunningActiveDepegCount !== undefined
          ? { longRunningActiveDepegCount: value.incidents.data.longRunningActiveDepegCount }
          : {}),
      };
    } else if (!incidentsMeta.data.reason) {
      return invalid(["incidents"], "Unavailable lanes require a reason");
    }

    const pulse = parsePulse(value.pulse);
    if (!pulse.ok) return invalid(pulse.path, pulse.message);

    const projected: HomepageSnapshot = {
      market: { data: marketData.data, meta: marketMeta.data },
      psi: { data: psiData, meta: psiMeta.data },
      incidents: { data: incidentsData, meta: incidentsMeta.data },
      ...(pulse.data !== undefined ? { pulse: pulse.data } : {}),
    };
    return { success: true, data: projected };
  },
};

export const HOMEPAGE_SNAPSHOT_QUERY_DESCRIPTOR = defineApiQuery(
  { queryKey: ["homepage-snapshot"] as const, path: API_PATHS.homepageSnapshot(), producerIntervalMs: CRON_15MIN },
  "plain",
  HomepageSnapshotLightSchema,
);
