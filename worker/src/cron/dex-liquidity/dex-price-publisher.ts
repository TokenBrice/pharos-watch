import { shareRateQuoteChain } from "@shared/lib/onchain-supply-probe";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { resolveChainId } from "@shared/types/chain-identity";
import { weightedMedian } from "@shared/lib/stats";
import { relativeBps } from "@shared/lib/depeg-signals";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { runFencedBestEffort } from "../../lib/db";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD, DEX_PROTOCOL_SOURCE_MIN_TVL_USD, isBlockedDexId } from "../../lib/dex-cron-constants";
import { isFreshDexPoolObservation } from "../../lib/depeg-trust-policy";
import { validatePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import { logWorkerEvent, logWorkerEventArgs } from "../../lib/structured-log";
import type { PriceValidationReferences } from "../../lib/price-validation";
import {
  CURVE_NAV_SPOT_QUOTE_POLICY,
  CURVE_NAV_SPOT_QUOTE_POLICY_ID,
} from "../../lib/dex-liquidity-curve-policy";
import type {
  DexPriceObs,
  LiquidityMetrics,
} from "./types";
import { dexPriceConfidenceForSourceFamily } from "./constants";
import { classifyDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import { admitsRollbackDexVote, classifyDexObservationLineage, configuredPrimaryUpstreamKeys, getDexGroupLineage, getDexObservationLineage, selectIndependentChallengerPools, type DexLineageGapReason, type DexPriceLineage } from "../../lib/dex-liquidity-price-lineage";
import { pricesAgreeWithinBps } from "../../lib/price-divergence";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { dexPriceEvidenceWeight } from "./coingecko-tickers-shared";
import {
  aggregateProtocolSources,
  buildCurveNavRejectedPoolFilter,
  buildDexPriceObservationsFromRetainedPools,
  classifyPoolCurveNavIntegrityFailure,
  collapseDuplicateObservations,
  hasDexPricePrimaryReference,
  isValidClockedNavCorroboratorObservation,
  matchesRejectedCurveNavPool,
  normalizeCurveNavScoringRejectionReason,
  oldestPriceObservation,
  pickDecisiveCurveNavRejectionReason,
  projectRetainedPoolPrice,
  selectClockedCurveNavObservations,
  type CurveNavQuoteRejectionRecord,
  type CurveNavQuoteScoringRejectionReason,
} from "./scoring-helpers";
import { DEX_LIQUIDITY_SCORING_BATCH_SIZE, flushScoringStatements, pruneExpiredDexPriceStages, type DexPriceStageRetentionResult } from "./dex-scoring-stage-store";
import { type DexPublicationCommitResult, commitDexLiquidityPublication, markDexLiquidityGenerationFailed } from "./persistence";

const PRIMARY_PRICE_OUTLIER_MAX_DEVIATION_RATIO = 2.5;
const DISPLAY_PRICE_RATIO_MIN = 0.5,
  DISPLAY_PRICE_RATIO_MAX = 2.0;

/** The rollback reader gates independent votes on this clock and ignores lineage. */
function projectAggregateClock(clock: number | null, lineage: DexPriceLineage | null, claimedKeys: ReadonlySet<string>) {
  return clock != null && !admitsRollbackDexVote(lineage?.upstreamKeys, claimedKeys)
    ? { aggregateObservedAt: null, displayAggregateObservedAt: clock }
    : { aggregateObservedAt: clock };
}

/** What happened to one current protocol lane: registered, in budget, and above the TVL floor. */
type DexLaneOutcome =
  | "votes-lineage-proven"
  | "votes-lineage-absent"
  | "withheld-lineage-unproven"
  | "withheld-shares-primary-upstream"
  | "withheld-shares-peer-upstream";

function projectProtocolSources(
  sources: ReturnType<typeof aggregateProtocolSources>, clock: number | null, primaryKeys: ReadonlySet<string>, nowSec: number,
) {
  const admissible = new Set(sources.filter((source) => admitsRollbackDexVote(source.upstreamKeys, primaryKeys)));
  const current = new Set(sources.filter((source) => source.tvl >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD &&
    isFreshDexPoolObservation(source.observedAt, nowSec) &&
    validatePricingSourceFreshness({ source: `${source.protocol}-dex`, observedAt: source.observedAt, nowSec }).accepted));
  const currentKeys = new Set([...admissible].flatMap((source) => current.has(source) ? source.upstreamKeys ?? [] : []));
  // A stale, unregistered, or thin protocol cannot link otherwise independent current sources.
  const candidates = [...admissible].filter((source) => current.has(source) || admitsRollbackDexVote(source.upstreamKeys, currentKeys));
  const selected = new Set(selectIndependentChallengerPools(candidates, (source) => current.has(source) ? source.observedAt! : 0));
  const displaySources = sources.map((source) => clock == null ? source : { ...source, ...(selected.has(source)
    ? { aggregateObservedAt: clock }
    : { aggregateObservedAt: null, displayAggregateObservedAt: clock }) });
  // Keep complete current receipts for readers that can check which upstreams supplied the primary quote.
  const lineageSources = sources.filter((source) => source.upstreamKeys?.length &&
    (selected.has(source) || (current.has(source) && !admissible.has(source))))
    .map((source) => clock == null ? source : { ...source, aggregateObservedAt: clock });
  const laneOutcomes = [...current].map((source): DexLaneOutcome =>
    selected.has(source) ? source.upstreamKeys === undefined ? "votes-lineage-absent" : "votes-lineage-proven"
      : source.upstreamKeys?.length === 0 ? "withheld-lineage-unproven"
        : admissible.has(source) ? "withheld-shares-peer-upstream" : "withheld-shares-primary-upstream");
  return { displaySources, votingSources: displaySources.filter((_, index) => selected.has(sources[index]!)), lineageSources, laneOutcomes };
}

/** Publish retained-pool prices plus independent, zero-TVL exchange price evidence. */
export interface DexPricePersistenceDiagnostics {
  publicationOutcome: DexPublicationCommitResult["outcome"] | "skipped";
  contributorAdmissionByStablecoin?: Array<{
    stablecoinId: string;
    inBudgetContributorCount: number;
    totalContributorCount: number;
    fallbackReason: "no-in-budget-contributors" | null;
  }>;
  /** Telemetry only; admission and voting never read it. Absent lineage and unproven lineage stay separate. */
  priceLaneLineage?: {
    observationsByLineage: Partial<Record<"lineage-proven" | DexLineageGapReason, number>>;
    currentLanesByOutcome: Partial<Record<DexLaneOutcome, number>>;
    /** Coins with two current lanes, and coins where at least two of them can each supply an independent vote. */
    coinsWithTwoCurrentPriceLanes: number;
    coinsWithTwoUsablePriceLanes: number;
  };
  rejectedObservationCount: number;
  rejectedByStablecoin: Array<{
    stablecoinId: string;
    reason: "peg-impossible";
    observations: Array<{
      chain: string;
      protocol: string;
      poolKey: string | null;
      price: number;
      tvl: number;
      sourceFamily: string | null;
    }>;
    truncated: number;
  }>;
  truncatedStablecoins: number;
  /** Fail-closed withhold records: a primary-anchored publication whose
   *  primary reference is NULL, or a clocked Curve NAV asset whose quotes were
   *  rejected without an independently verified venue, is withheld (R2/R4). */
  withheldByStablecoin?: Array<{
    stablecoinId: string;
    reason: "primary-missing" | CurveNavQuoteScoringRejectionReason;
    observationCount: number;
    totalTvlUsd: number;
  }>;
  truncatedWithheldStablecoins?: number;
  /** Scoring-time clocked Curve StableSwap-NG NAV quote rejections (R4). */
  curveNavRejectedByStablecoin?: Array<{
    stablecoinId: string;
    rejections: Array<{
      poolKey: string | null;
      reason: CurveNavQuoteScoringRejectionReason;
    }>;
    truncated: number;
  }>;
  truncatedCurveNavRejectedStablecoins?: number;
  retention?: DexPriceStageRetentionResult;
}

const MAX_DEX_PRICE_REJECTION_ASSETS = 20;
const MAX_DEX_PRICE_REJECTIONS_PER_ASSET = 5;

export async function computeDexPrices({
  db,
  retainedPoolsByStablecoin,
  nowSec,
  primaryPrices,
  references,
  signal,
  exactPriceEvidenceByStablecoin,
  generationId = `dex-liquidity-${nowSec}`,
  admissionNowSec = nowSec,
  curveNavRejectionsByStablecoin,
}: {
  db: D1Database;
  retainedPoolsByStablecoin: Map<string, LiquidityMetrics["topPools"]>;
  nowSec: number;
  /**
   * Publication wall clock for contributor admission. The exact-pool refresh
   * stamps contributors after `nowSec` (the sync start), so admitting against
   * `nowSec` rejected every refreshed pool as future-dated.
   */
  admissionNowSec?: number;
  primaryPrices: ReadonlyMap<string, number>;
  references?: PriceValidationReferences;
  signal?: AbortSignal;
  exactPriceEvidenceByStablecoin?: Map<string, DexPriceObs[]>;
  generationId?: string;
  curveNavRejectionsByStablecoin?: ReadonlyMap<string, ReadonlyArray<CurveNavQuoteRejectionRecord>>;
}): Promise<DexPricePersistenceDiagnostics> {
  if (!generationId.trim()) throw new Error("DEX price publication requires a generation id");
  try {
    return await stageAndCommitDexPrices({
      db, retainedPoolsByStablecoin, nowSec, primaryPrices, references, signal,
      exactPriceEvidenceByStablecoin, generationId, admissionNowSec, curveNavRejectionsByStablecoin,
    });
  } catch (error) {
    if (!signal?.aborted) await markDexLiquidityGenerationFailed(db, generationId, error, nowSec);
    throw error;
  }
}

/**
 * Stage this generation's price rows beside its staged liquidity rows, then
 * commit both through the shared atomic cutover. The generation is a staged
 * candidate here, not an already-published one.
 */
async function stageAndCommitDexPrices({
  db,
  retainedPoolsByStablecoin,
  nowSec,
  primaryPrices,
  references,
  signal,
  exactPriceEvidenceByStablecoin,
  generationId,
  admissionNowSec,
  curveNavRejectionsByStablecoin,
}: {
  db: D1Database;
  retainedPoolsByStablecoin: Map<string, LiquidityMetrics["topPools"]>;
  nowSec: number;
  admissionNowSec: number;
  primaryPrices: ReadonlyMap<string, number>;
  references?: PriceValidationReferences;
  signal?: AbortSignal;
  exactPriceEvidenceByStablecoin?: Map<string, DexPriceObs[]>;
  generationId: string;
  curveNavRejectionsByStablecoin?: ReadonlyMap<string, ReadonlyArray<CurveNavQuoteRejectionRecord>>;
}): Promise<DexPricePersistenceDiagnostics> {
  throwIfAborted(signal);
  const retention = await pruneExpiredDexPriceStages(db, generationId, nowSec, signal);
  if (retention.error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "expired_price_stage_prune_failed",
      job: "sync-dex-liquidity",
      message: "Failed to prune expired DEX price stages",
      error: retention.error,
    });
  }
  const existingRows = await db.prepare("SELECT stablecoin_id FROM dex_prices").all<{ stablecoin_id: string }>();
  const existingIds = new Set((existingRows.results ?? []).map((row) => row.stablecoin_id));
  throwIfAborted(signal);
  await runFencedBestEffort(
    db.prepare("DELETE FROM dex_price_run_rows WHERE generation_id = ?").bind(generationId), "owner-scoped-cleanup",
  );
  throwIfAborted(signal);

  const priceStmts: D1PreparedStatement[] = [];
  const queuePriceStatement = async (statement: D1PreparedStatement): Promise<void> => {
    priceStmts.push(statement);
    if (priceStmts.length >= DEX_LIQUIDITY_SCORING_BATCH_SIZE) {
      await flushScoringStatements(db, priceStmts, signal);
    }
  };
  const observedIds = new Set<string>();
  let collapsedDuplicateGroups = 0;
  let collapsedDuplicateObservations = 0;
  let rejectedObservationCount = 0;
  let rejectedStablecoinCount = 0;
  let withheldStablecoinCount = 0;
  let curveNavRejectedStablecoinCount = 0;
  const rejectedByStablecoin: DexPricePersistenceDiagnostics["rejectedByStablecoin"] = [];
  const withheldByStablecoin: NonNullable<DexPricePersistenceDiagnostics["withheldByStablecoin"]> = [];
  const curveNavRejectedByStablecoin: NonNullable<DexPricePersistenceDiagnostics["curveNavRejectedByStablecoin"]> = [];
  const contributorAdmissionByStablecoin: NonNullable<DexPricePersistenceDiagnostics["contributorAdmissionByStablecoin"]> = [];
  const priceLaneLineage: NonNullable<DexPricePersistenceDiagnostics["priceLaneLineage"]> = {
    observationsByLineage: {}, currentLanesByOutcome: {}, coinsWithTwoCurrentPriceLanes: 0, coinsWithTwoUsablePriceLanes: 0,
  };
  const recordPriceLanes = (rows: readonly DexPriceObs[], outcomes: readonly DexLaneOutcome[]) => {
    const { observationsByLineage, currentLanesByOutcome } = priceLaneLineage;
    for (const row of rows) {
      const lineage = classifyDexObservationLineage(row);
      const key = typeof lineage === "string" ? lineage : "lineage-proven";
      observationsByLineage[key] = (observationsByLineage[key] ?? 0) + 1;
    }
    for (const outcome of outcomes) currentLanesByOutcome[outcome] = (currentLanesByOutcome[outcome] ?? 0) + 1;
    if (outcomes.length >= 2) priceLaneLineage.coinsWithTwoCurrentPriceLanes++;
    if (outcomes.filter((outcome) => outcome.startsWith("votes-")).length >= 2) priceLaneLineage.coinsWithTwoUsablePriceLanes++;
  };
  const recordCurveNavRejections = (
    stablecoinId: string,
    rejections: readonly CurveNavQuoteRejectionRecord[],
  ) => {
    if (rejections.length === 0) return;
    curveNavRejectedStablecoinCount++;
    if (curveNavRejectedByStablecoin.length < MAX_DEX_PRICE_REJECTION_ASSETS) {
      curveNavRejectedByStablecoin.push({
        stablecoinId,
        rejections: rejections.slice(0, MAX_DEX_PRICE_REJECTIONS_PER_ASSET).map((entry) => ({
          poolKey: entry.poolKey,
          reason: entry.reason,
        })),
        truncated: Math.max(0, rejections.length - MAX_DEX_PRICE_REJECTIONS_PER_ASSET),
      });
    }
  };
  const admittedAtSec = Math.max(nowSec, admissionNowSec);
  const priceEvidence = buildDexPriceObservationsFromRetainedPools(
    retainedPoolsByStablecoin,
    exactPriceEvidenceByStablecoin,
    true,
    admittedAtSec,
  );
  const poolEmbeddedRejectionsByStablecoin = new Map<string, CurveNavQuoteRejectionRecord[]>();
  const pushEmbeddedRejection = (stablecoinId: string, record: CurveNavQuoteRejectionRecord) => {
    const list = poolEmbeddedRejectionsByStablecoin.get(stablecoinId) ?? [];
    list.push(record);
    poolEmbeddedRejectionsByStablecoin.set(stablecoinId, list);
  };
  for (const [stablecoinId, pools] of retainedPoolsByStablecoin) {
    for (const pool of pools) {
      const embeddedReason = pool.extra?.curveNavSpotQuoteRejectedReason;
      if (embeddedReason !== undefined) {
        pushEmbeddedRejection(stablecoinId, {
          poolKey: pool.poolId,
          chain: pool.chain,
          reason: normalizeCurveNavScoringRejectionReason(embeddedReason),
        });
      }
      if (pool.curveNavSpotQuote !== undefined) {
        const droppedBeforeProjection =
          isBlockedDexId(pool.project) ||
          !Number.isFinite(pool.tvlUsd) ||
          pool.tvlUsd < DEX_PRICE_OBSERVATION_MIN_TVL_USD ||
          typeof pool.price !== "number" ||
          !Number.isFinite(pool.price) ||
          pool.price <= 0 ||
          projectRetainedPoolPrice(pool, stablecoinId, admittedAtSec) == null;
        if (droppedBeforeProjection) {
          // Classify every dropped tagged Curve quote BEFORE the $10K price TVL floor
          // or unprojectable price omits it, so integrity failures never vanish.
          const integrityFailure = classifyPoolCurveNavIntegrityFailure(pool, admittedAtSec);
          pushEmbeddedRejection(stablecoinId, {
            poolKey: pool.poolId,
            chain: pool.chain,
            reason: integrityFailure ?? "insufficient-support",
          });
        }
      }
    }
  }
  const handledCurveNavRejectionIds = new Set<string>();
  for (const [id, retained] of priceEvidence) {
    throwIfAborted(signal);
    // Vaults with a share price per chain: only pools on the chain the asset price quotes may price it.
    const quoteChain = shareRateQuoteChain(id);
    const observations = quoteChain ? retained.filter(({ chain }) => resolveChainId(chain) === quoteChain) : retained;
    if (observations.length === 0) continue;

    const {
      collapsed: collapsedObservations,
      duplicateGroups,
      duplicateObservations,
    } = collapseDuplicateObservations(observations);
    collapsedDuplicateGroups += duplicateGroups;
    collapsedDuplicateObservations += duplicateObservations;
    if (collapsedObservations.length === 0) continue;

    // Validate before selecting the aggregate so an impossible quote cannot
    // enter dex_prices while merely being hidden from price_sources_json.
    const priorRejections = [
      ...(curveNavRejectionsByStablecoin?.get(id) ?? []),
      ...(poolEmbeddedRejectionsByStablecoin.get(id) ?? []),
    ];
    if (priorRejections.length > 0) handledCurveNavRejectionIds.add(id);
    const curveNavSelection = selectClockedCurveNavObservations(collapsedObservations, admittedAtSec, priorRejections);
    const coinCurveNavRejections: CurveNavQuoteRejectionRecord[] = [...curveNavSelection.rejected];
    const candidateObservations = curveNavSelection.observations;
    if (candidateObservations.length === 0) {
      recordCurveNavRejections(id, coinCurveNavRejections);
      if (coinCurveNavRejections.length > 0) {
        withheldStablecoinCount++;
        if (withheldByStablecoin.length < MAX_DEX_PRICE_REJECTION_ASSETS) {
          withheldByStablecoin.push({
            stablecoinId: id,
            reason: pickDecisiveCurveNavRejectionReason(coinCurveNavRejections),
            observationCount: collapsedObservations.length,
            totalTvlUsd: Math.round(collapsedObservations.reduce((sum, obs) => sum + obs.tvl, 0)),
          });
        }
      }
      continue;
    }

    const plausibleObservations: DexPriceObs[] = [];
    const rejectedObservations: DexPriceObs[] = [];
    const currentLineage = candidateObservations.flatMap((row) => {
      const lineage = getDexObservationLineage(row);
      return lineage && row.observedAt != null && row.observedAt <= admittedAtSec &&
        admittedAtSec - row.observedAt < DEX_FRESHNESS_SEC ? [{ row, lineage }] : [];
    });
    for (const observation of candidateObservations) {
      const status = classifyDexObservationPrice(id, observation.price, references);
      const deciding = status === "provisional" ? currentLineage.find(({ row }) => row === observation) : undefined;
      const corroborated = deciding && currentLineage.some(({ row, lineage }) =>
        pricesAgreeWithinBps(row.price, observation.price, DIVERGENCE_THRESHOLD_BPS) &&
        lineage.upstreamKeys.every((key) => !deciding.lineage.upstreamKeys.includes(key)));
      (status === "accepted" || corroborated ? plausibleObservations : rejectedObservations).push(observation);
    }
    if (rejectedObservations.length > 0) {
      rejectedObservationCount += rejectedObservations.length;
      rejectedStablecoinCount++;
      if (rejectedByStablecoin.length < MAX_DEX_PRICE_REJECTION_ASSETS) {
        rejectedByStablecoin.push({
          stablecoinId: id,
          reason: "peg-impossible",
          observations: rejectedObservations.slice(0, MAX_DEX_PRICE_REJECTIONS_PER_ASSET).map((observation) => ({
            chain: observation.chain,
            protocol: observation.protocol,
            poolKey: observation.poolKey ?? null,
            price: observation.price,
            tvl: observation.tvl,
            sourceFamily: observation.sourceFamily ?? null,
          })),
          truncated: Math.max(0, rejectedObservations.length - MAX_DEX_PRICE_REJECTIONS_PER_ASSET),
        });
      }
    }

    // Re-verify post-plausibility that corroborated clocked Curve NAV quotes still
    // have surviving corroborator(s) meeting combined TVL after plausibility filtering.
    const verifiedPlausibleByPoolKey = new Map<string, DexPriceObs>();
    for (const obs of plausibleObservations) {
      if (obs.curveNavSpotQuote == null && obs.verifiedClockedVenue === true && obs.poolKey) {
        const existing = verifiedPlausibleByPoolKey.get(obs.poolKey);
        if (!existing || obs.tvl > existing.tvl) verifiedPlausibleByPoolKey.set(obs.poolKey, obs);
      }
    }
    const postPlausibilityObs: DexPriceObs[] = [];
    for (const obs of plausibleObservations) {
      if (obs.curveNavSpotQuote?.admissionMode !== "corroborated") {
        postPlausibilityObs.push(obs);
        continue;
      }
      const survivingCorroborators: DexPriceObs[] = [];
      for (const poolId of new Set(obs.curveNavSpotQuote.corroboratorPoolIds ?? [])) {
        const candidate = verifiedPlausibleByPoolKey.get(poolId);
        if (candidate && isValidClockedNavCorroboratorObservation(candidate, obs, admittedAtSec)) {
          survivingCorroborators.push(candidate);
        }
      }
      const combinedTvl = obs.tvl + survivingCorroborators.reduce((sum, entry) => sum + entry.tvl, 0);
      if (
        survivingCorroborators.length === 0 ||
        combinedTvl < CURVE_NAV_SPOT_QUOTE_POLICY.corroboratedCombinedMinTvlUsd
      ) {
        coinCurveNavRejections.push({ poolKey: obs.poolKey ?? null, chain: obs.chain, reason: "corroborator-missing" });
        continue;
      }
      postPlausibilityObs.push({
        ...obs,
        curveNavSpotQuote: {
          ...obs.curveNavSpotQuote,
          corroboratorPoolIds: survivingCorroborators.map((entry) => entry.poolKey!),
        },
      });
    }
    const finalPlausibleObservations = postPlausibilityObs.some((obs) => obs.curveNavSpotQuote != null)
      ? postPlausibilityObs
      : (() => {
          if (coinCurveNavRejections.length === 0) return postPlausibilityObs;
          const filter = buildCurveNavRejectedPoolFilter(coinCurveNavRejections);
          return postPlausibilityObs.filter(
            (obs) => !matchesRejectedCurveNavPool(obs.poolKey, obs.chain, obs.protocol, filter),
          );
        })();
    recordCurveNavRejections(id, coinCurveNavRejections);
    if (finalPlausibleObservations.length === 0) {
      if (coinCurveNavRejections.length > 0 && plausibleObservations.length > 0) {
        withheldStablecoinCount++;
        if (withheldByStablecoin.length < MAX_DEX_PRICE_REJECTION_ASSETS) {
          withheldByStablecoin.push({
            stablecoinId: id,
            reason: pickDecisiveCurveNavRejectionReason(coinCurveNavRejections),
            observationCount: plausibleObservations.length,
            totalTvlUsd: Math.round(plausibleObservations.reduce((sum, obs) => sum + obs.tvl, 0)),
          });
        }
      }
      continue;
    }

    // Look up primary price early — used for outlier filtering and deviation calc.
    // Fail closed (R2/R4): every guard below (outlier filter, deviation band,
    // display-ratio band) is primary-anchored, and a NULL primary used to turn
    // all of them into no-ops — the path that published an unguardable DEX row
    // from broken Sophon pools. Withhold the row with a machine-readable
    // reason instead of publishing as if the guards had passed.
    const primaryPrice = primaryPrices.get(id);
    if (!hasDexPricePrimaryReference(primaryPrice)) {
      withheldStablecoinCount++;
      if (withheldByStablecoin.length < MAX_DEX_PRICE_REJECTION_ASSETS) {
        withheldByStablecoin.push({
          stablecoinId: id,
          reason: "primary-missing",
          observationCount: finalPlausibleObservations.length,
          totalTvlUsd: Math.round(finalPlausibleObservations.reduce((sum, obs) => sum + obs.tvl, 0)),
        });
      }
      continue;
    }
    observedIds.add(id);

    const inBudgetObservations = finalPlausibleObservations.filter((observation) =>
      typeof observation.observedAt === "number" && Number.isFinite(observation.observedAt) &&
      observation.observedAt > 0 && observation.observedAt <= admittedAtSec &&
      admittedAtSec - observation.observedAt < DEX_FRESHNESS_SEC
    );
    // With no current contributor, preserve the full blend for conservative vetoes.
    const aggregateObservations = inBudgetObservations.length > 0 ? inBudgetObservations : finalPlausibleObservations;
    contributorAdmissionByStablecoin.push({
      stablecoinId: id,
      inBudgetContributorCount: inBudgetObservations.length,
      totalContributorCount: finalPlausibleObservations.length,
      fallbackReason: inBudgetObservations.length === 0 ? "no-in-budget-contributors" : null,
    });

    // Filter extreme outliers relative to primary price before computing median.
    // When a source (e.g. CoinGecko aggregate) reports a price near peg for a severely
    // depegged stablecoin, its high TVL can dominate the TVL-weighted median.
    // Only apply when 3+ observations exist and majority by count agrees with primary.
    // Clocked Curve NG NAV quotes stay unclamped relative to protocol NAV (R7),
    // but ONLY when at least one clocked Curve quote survived plausibility.
    const hasPlausibleCurveNav = aggregateObservations.some((obs) => obs.curveNavSpotQuote != null);
    let medianInputObs = aggregateObservations;
    if (!hasPlausibleCurveNav && aggregateObservations.length >= 3) {
      const nearPrimary = aggregateObservations.filter((o) => {
        const ratio = o.price / primaryPrice;
        return (
          ratio >= 1 / PRIMARY_PRICE_OUTLIER_MAX_DEVIATION_RATIO && ratio <= PRIMARY_PRICE_OUTLIER_MAX_DEVIATION_RATIO
        );
      });
      if (nearPrimary.length >= 2 && nearPrimary.length > aggregateObservations.length / 2) {
        medianInputObs = nearPrimary;
      }
    }

    // Pool prices retain confidence-adjusted TVL weights. Exchange tickers
    // use observed 24h USD volume, with zero liquidity attribution.
    const medianPrice = weightedMedian(
      medianInputObs.map((observation) => ({
        value: observation.price,
        weight: dexPriceEvidenceWeight(observation) * dexPriceConfidenceForSourceFamily(observation.sourceFamily),
      })),
    ) ?? medianInputObs[0].price;

    // Preserve the full-blend fallback's existing veto depth and display provenance.
    const publishedObservations = inBudgetObservations.length > 0 ? medianInputObs : finalPlausibleObservations;
    const publishedCurveNavCaptures = publishedObservations.flatMap((obs) =>
      obs.curveNavSpotQuote ? [obs.curveNavSpotQuote] : [],
    );
    const hasPublishedCurveNav = publishedCurveNavCaptures.length > 0;
    const totalTvl = publishedObservations.reduce((s, o) => s + o.tvl, 0);
    const deviationBps = relativeBps(medianPrice, primaryPrice)?.bps ?? null;

    // Guard against retained pools whose prices are off-peg for the tracked stablecoin.
    // This protects price_sources_json (the "show all sources" UI) from alias-collapse
    // contamination like Fantom USDC.e rows at $0.044 flowing into usdc-circle.priceSources.
    // The scoring-level sanity gate has a wide 1% floor to avoid rejecting legitimately
    // depegged stablecoins. For the per-protocol display surface, apply a tighter 50%
    // primary-price ratio guard on top so near-peg alias-collapse rows are filtered.
    // Clocked Curve NG NAV spot quotes bypass the 0.5x–2.0x clamp so genuine >50%
    // distressed NAV discounts stay observable (R7).
    const sanePriceObs = hasPublishedCurveNav
      ? publishedObservations
      : publishedObservations.filter((obs) => {
          const ratio = obs.price / primaryPrice;
          return ratio >= DISPLAY_PRICE_RATIO_MIN && ratio <= DISPLAY_PRICE_RATIO_MAX;
        });
    // The clock covers every published input (price, count, TVL), not the display-source filter.
    const aggregateObservedAt = oldestPriceObservation(publishedObservations);
    const protocolSources = aggregateProtocolSources(sanePriceObs, { nowSec: admittedAtSec });
    const lineage = getDexGroupLineage(medianInputObs);
    const countedLineage = publishedObservations === medianInputObs ? lineage : getDexGroupLineage(publishedObservations);
    const meta = WORKER_TRACKED_META_BY_ID.get(id);
    const primaryKeys = configuredPrimaryUpstreamKeys(id);
    const { displaySources, votingSources, lineageSources, laneOutcomes } = projectProtocolSources(protocolSources, aggregateObservedAt, primaryKeys, admittedAtSec);
    recordPriceLanes(sanePriceObs, laneOutcomes);
    const hasDisplayOnlySources = votingSources.length !== displaySources.length;
    // Receipt-bearing votes stay separate so only lineage-aware readers can use them.
    const sources = votingSources.filter((source) => source.upstreamKeys === undefined);
    const priceSources = {
      ...(hasDisplayOnlySources && aggregateObservedAt != null
        ? { aggregateObservedAt: null, displayAggregateObservedAt: aggregateObservedAt }
        : projectAggregateClock(aggregateObservedAt, lineage, primaryKeys)),
      sources,
      ...(lineageSources.length > 0 && { lineageSources }),
      ...(sources.length !== displaySources.length && { displaySources }),
      ...(lineage && { pricePoolKeys: lineage.pricePoolKeys, upstreamKeys: lineage.upstreamKeys }),
      aggregateContributors: countedLineage?.aggregateContributors ?? [],
      ...(hasPublishedCurveNav
        ? {
            quotePolicy: CURVE_NAV_SPOT_QUOTE_POLICY_ID,
            quoteMaxAgeSec: CURVE_NAV_SPOT_QUOTE_POLICY.quoteMaxAgeSec,
            quotePublishedAtSec: admittedAtSec,
            quoteCaptures: publishedCurveNavCaptures.map((capture) => ({
              poolId: capture.poolId,
              blockNumber: capture.blockNumber,
              blockHash: capture.blockHash,
              poolRatioObservedAt: capture.poolRatioObservedAt,
              quoteMarkObservedAt: capture.quoteMarkObservedAt,
              captureEvaluatedAtSec: capture.captureEvaluatedAtSec,
              sourceGenerationId: capture.sourceGenerationId,
              admissionMode: capture.admissionMode,
              ...(capture.corroboratorPoolIds?.length
                ? { corroboratorPoolIds: [...capture.corroboratorPoolIds] }
                : {}),
            })),
          }
        : {}),
    };
    const symbol = meta?.symbol ?? id;

    await queuePriceStatement(
      db
        .prepare(
          `INSERT INTO dex_price_run_rows
            (stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl,
             deviation_from_primary_bps, primary_price_at_calc, price_sources_json, updated_at, generation_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(generation_id, stablecoin_id) DO UPDATE SET
            symbol = excluded.symbol,
            dex_price_usd = excluded.dex_price_usd,
            source_pool_count = excluded.source_pool_count,
            source_total_tvl = excluded.source_total_tvl,
            deviation_from_primary_bps = excluded.deviation_from_primary_bps,
            primary_price_at_calc = excluded.primary_price_at_calc,
            price_sources_json = excluded.price_sources_json,
            updated_at = excluded.updated_at`,
        )
        .bind(
          id,
          symbol,
          // Persist the admitted median at full precision: a fixed 1e-6
          // quantization contradicts the deviation computed from this same
          // value for low-unit pegs (R7).
          medianPrice,
          publishedObservations.length,
          Math.round(totalTvl),
          deviationBps,
          primaryPrice,
          JSON.stringify(priceSources),
          nowSec,
          generationId,
        ),
    );
  }

  // Coins with zero price evidence record their Curve NAV candidate rejections in
  // R4 diagnostics without inflating withheldStablecoinCount (nothing was withheld).
  const allUnseenRejectionIds = new Set<string>([
    ...(curveNavRejectionsByStablecoin?.keys() ?? []),
    ...poolEmbeddedRejectionsByStablecoin.keys(),
  ]);
  for (const id of allUnseenRejectionIds) {
    if (handledCurveNavRejectionIds.has(id)) continue;
    const rejections = [
      ...(curveNavRejectionsByStablecoin?.get(id) ?? []),
      ...(poolEmbeddedRejectionsByStablecoin.get(id) ?? []),
    ];
    if (rejections.length === 0) continue;
    recordCurveNavRejections(id, rejections);
  }

  let retiredCount = 0;
  for (const existingId of existingIds) {
    throwIfAborted(signal);
    if (observedIds.has(existingId)) continue;
    retiredCount++;
  }

  await flushScoringStatements(db, priceStmts, signal);
  const staged = await db
    .prepare(
      `/* pharos:dex-scoring:price-stage-coverage */
       SELECT COUNT(*) AS row_count
       FROM dex_price_run_rows
       WHERE generation_id = ?`,
    )
    .bind(generationId)
    .first<{ row_count: number }>();
  if (staged?.row_count !== observedIds.size) {
    throw new Error(
      `Incomplete DEX price stage for ${generationId} (rows=${staged?.row_count ?? 0}/${observedIds.size})`,
    );
  }

  const publication = await commitDexLiquidityPublication(db, {
    generationId, nowSec, priceRowCount: observedIds.size, signal,
  });
  if (publication.outcome === "already-published") {
    logWorkerEventArgs("handler", "warn",
      `[dex-liquidity] ${generationId} was already published; this attempt left live DEX liquidity and prices unchanged`,
    );
  }

  try {
    const cleanup = await db.prepare("DELETE FROM dex_price_run_rows WHERE generation_id = ?").bind(generationId).run();
    const cleanedRows = Number(cleanup.meta?.changes ?? 0);
    if (cleanedRows !== observedIds.size) {
      logWorkerEventArgs("handler", "warn",
        `[dex-liquidity] DEX price stage cleanup removed ${cleanedRows}/${observedIds.size} rows for ${generationId}`,
      );
    }
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("handler", "warn", `[dex-liquidity] Failed to clean published DEX price stage ${generationId}: ${String(error)}`);
  }

  if (publication.outcome === "published" && (observedIds.size > 0 || retiredCount > 0 || withheldStablecoinCount > 0)) {
    const withheldReasons = [...new Set(withheldByStablecoin.map((entry) => entry.reason))];
    const withheldDetail = withheldReasons.length === 1 && withheldReasons[0] === "primary-missing"
      ? `; withheld ${withheldStablecoinCount} asset(s) with no admitted primary comparison price (reason: primary-missing)`
      : `; withheld ${withheldStablecoinCount} asset(s) (reasons: ${withheldReasons.join(", ")})`;
    logWorkerEventArgs("handler", withheldStablecoinCount > 0 ? "warn" : "info",
      `[dex-liquidity] Wrote ${observedIds.size} DEX price observations to dex_prices` +
        (collapsedDuplicateGroups > 0
          ? ` after collapsing ${collapsedDuplicateObservations} duplicate observations across ${collapsedDuplicateGroups} pool group(s)`
          : "") +
        (retiredCount > 0 ? ` and retired ${retiredCount} stale rows` : "") +
        (withheldStablecoinCount > 0 ? withheldDetail : ""),
    );
  }
  return {
    publicationOutcome: publication.outcome,
    ...(contributorAdmissionByStablecoin.length > 0 ? { contributorAdmissionByStablecoin } : {}),
    ...(Object.keys(priceLaneLineage.observationsByLineage).length > 0 ? { priceLaneLineage } : {}),
    rejectedObservationCount,
    rejectedByStablecoin,
    truncatedStablecoins: Math.max(0, rejectedStablecoinCount - rejectedByStablecoin.length),
    ...(withheldStablecoinCount > 0
      ? {
          withheldByStablecoin,
          truncatedWithheldStablecoins: Math.max(0, withheldStablecoinCount - withheldByStablecoin.length),
        }
      : {}),
    ...(curveNavRejectedStablecoinCount > 0
      ? {
          curveNavRejectedByStablecoin,
          truncatedCurveNavRejectedStablecoins: Math.max(
            0,
            curveNavRejectedStablecoinCount - curveNavRejectedByStablecoin.length,
          ),
        }
      : {}),
    retention,
  };
}
