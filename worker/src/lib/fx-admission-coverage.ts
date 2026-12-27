import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { getReferenceMarket, getReferenceSessionState } from "@shared/lib/reference-market-hours";
import { evaluateReferenceAdmission, REFERENCE_INTRADAY_BUDGET_SEC } from "@shared/lib/reference-admission";
import { isParityPrice, type PegRatesResult } from "@shared/lib/peg-rates";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinData } from "@shared/types/supply";
import { z } from "zod";
import { getCache } from "./db-cache";
import { parseJson } from "./json-parse";
import { getFxReferenceTypeFromState, type FxRateState } from "./fx-rate-state";
import { REALTIME_FX_CURRENCY_TO_PEG } from "./fx-config";
import { prepareStablecoinsGenerationCompanion, stablecoinsGenerationMatchesSql } from "./stablecoins-cache";

const CACHE_KEY = "fx-reference-admission-coverage:v1";
const ADMISSION_COVERAGE_CURRENCY_TO_PEG: Readonly<Record<string, string>> = {
  ...REALTIME_FX_CURRENCY_TO_PEG,
  GOLD: "peggedGOLD",
  SILVER: "peggedSILVER",
};
const second = z.number().int().positive();
const coverageSchema = z.object({
  generation: z.string().min(1),
  /** Generation of the publication that directly replaced this cohort, set in that publication's own batch. */
  successor: z.string().min(1).optional(),
  currencies: z.record(z.string(), z.object({
    decisionAt: second,
    sessionOpenedAt: second,
    missingSince: second.nullable(),
  }).refine((row) => row.sessionOpenedAt <= row.decisionAt &&
    (row.missingSince == null || (row.sessionOpenedAt <= row.missingSince && row.missingSince <= row.decisionAt)))),
});
type Coverage = z.output<typeof coverageSchema>;

function parseCoverage(value: string | undefined) {
  if (!value) return null;
  const json = parseJson(value);
  return json.ok ? coverageSchema.safeParse(json.value).data ?? null : null;
}

/**
 * Runs in the publisher's batch before its supply write and marks the coverage of the cohort being replaced.
 * A replayed batch finds its own cohort, matches nothing and keeps the first attempt's mark, so the
 * predecessor is proven by generation and never guessed from its age.
 */
export function prepareFxAdmissionSuccessor(db: D1Database, generation: string): D1PreparedStatement {
  return db.prepare(`
    UPDATE cache SET value = json_set(value, '$.successor', ?) WHERE key = ? AND EXISTS (
      SELECT 1 FROM cache AS base WHERE base.key = 'stablecoins' AND base.updated_at = cache.updated_at
        AND CASE WHEN json_valid(base.value) THEN json_extract(base.value, '$.fxAdmissionCoverageGeneration') END
          = CASE WHEN json_valid(cache.value) THEN json_extract(cache.value, '$.generation') END)
  `).bind(generation, CACHE_KEY);
}

/** Continuity needs the coverage row whose recorded successor is this generation; otherwise it is unknown. */
export async function recordFxAdmissionCoverage(
  db: D1Database, assets: readonly StablecoinData[], generationAt: number, generation: string,
  legacyOptions?: {
    state: FxRateState | null;
    decisionAt: number;
    contributors: PegRatesResult["contributors"];
    pegs?: ReadonlySet<string>;
  },
): Promise<void> {
  const stored = parseCoverage((await getCache(db, CACHE_KEY))?.value);
  const prior = stored?.successor === generation ? stored : null;
  const currencies: Coverage["currencies"] = {};
  const originalClocks = legacyOptions && !legacyOptions.pegs ? new Map(assets.map((asset) => [asset.id, asset.priceObservedAt])) : undefined;
  for (const asset of assets) {
    const flags = WORKER_ACTIVE_META_BY_ID.get(asset.id)?.flags;
    const currency = flags?.pegCurrency;
    const peg = currency && ADMISSION_COVERAGE_CURRENCY_TO_PEG[currency];
    const market = getReferenceMarket(currency);
    if (flags?.navToken || !currency || !peg || !market) continue;
    const verdict = asset.currentPeg?.referenceAdmission;
    const legacy = legacyOptions && verdict === undefined && (!legacyOptions.pegs || legacyOptions.pegs.has(peg)) ? legacyOptions : undefined;
    const decisionAt = legacy?.decisionAt ?? verdict?.decisionAtSec;
    const quoteAt = asset.priceObservedAt;
    if (!isParityPrice(asset) ||
        asset.priceObservedAtMode !== "upstream" || quoteAt == null || decisionAt == null ||
        quoteAt > decisionAt || decisionAt - quoteAt > REFERENCE_INTRADAY_BUDGET_SEC ||
        decisionAt < generationAt || decisionAt - generationAt > STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC) continue;
    if (!legacy && (verdict?.generation !== `stablecoins:${generationAt}` || verdict.quoteObservedAtSec !== quoteAt)) continue;
    const session = getReferenceSessionState(market, decisionAt);
    if (!session.open || quoteAt < session.sessionOpenedAtSec) continue;
    const reference = asset.currentPeg?.pegReference;
    let admitted = verdict?.status === "admitted" && asset.currentPeg?.admittedDeviationBps != null;
    if (legacy && reference?.source === "median") {
      const contributors = legacy.contributors?.[peg] ?? [];
      // A legacy display clock may alias collection time. Every selected receipt needs its original quote clock.
      admitted = asset.currentPeg?.currentDeviationBps != null && contributors.every(({ assetId, observedAtSec }) =>
        assetId !== undefined && originalClocks?.get(assetId) === observedAtSec) &&
        evaluateReferenceAdmission({ kind: "median", pegKey: peg, contributors, quoteObservedAtSec: quoteAt,
          decisionAtSec: decisionAt, rawDeviationBps: null, purpose: "current" }).status === "admitted";
    } else if (legacy) {
      const expectedSource = market === "metal" ? "fallback" : "fx";
      admitted = reference?.source === expectedSource && reference.valueUsd === legacy.state?.rates[peg] &&
        getFxReferenceTypeFromState(legacy.state, peg, REFERENCE_INTRADAY_BUDGET_SEC, decisionAt) === "fresh";
    }
    const current = currencies[currency];
    if (current && (current.missingSince === null || !admitted)) continue;
    const previous = prior?.currencies[currency];
    const since = previous?.missingSince;
    const continuous = previous && since != null && since >= session.sessionOpenedAtSec &&
      previous.sessionOpenedAt === session.sessionOpenedAtSec && previous.decisionAt <= decisionAt &&
      decisionAt - previous.decisionAt <= STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC;
    currencies[currency] = {
      decisionAt, sessionOpenedAt: session.sessionOpenedAtSec,
      missingSince: admitted ? null : continuous ? since : decisionAt,
    };
  }
  await prepareStablecoinsGenerationCompanion(db, CACHE_KEY, JSON.stringify({ generation, currencies }), generationAt, generation).run();
}

export async function loadFxAdmissionCoverage(db: D1Database, now: number) {
  // SAFETY: the interpolated predicate is static SQL from stablecoins-cache; every value is bound.
  const row = await db.prepare(`
    SELECT coverage.value FROM cache AS coverage JOIN cache AS assets
      ON assets.key = 'stablecoins' AND assets.updated_at = coverage.updated_at
      AND ${stablecoinsGenerationMatchesSql("assets", "json_extract(coverage.value, '$.generation')")}
    WHERE coverage.key = ? AND coverage.updated_at BETWEEN ? AND ?
  `).bind(CACHE_KEY, now - STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC, now).first<{ value: string }>();
  return parseCoverage(row?.value);
}
