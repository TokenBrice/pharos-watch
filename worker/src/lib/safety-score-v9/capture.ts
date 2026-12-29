import { projectMentoMarketPhase } from "../redemption-backstop-capacity/mento-phase";
import { ACTIVE_META_BY_ID, ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import { isScoredPegEvent, resolveAdmittedLiveBlindOpenDeviationBps, resolveHeldBlindOpenDeviation, type LastAdmittedDeviation, type LiveBlindOpenContext } from "@shared/lib/peg-utils";
import { deriveDepegSignal } from "@shared/lib/depeg-signals";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import {
  PEG_SCORE_LOOKBACK_SEC, coinTrackingStart, computeKeptPenaltyPegScore, computePegScore, computePremiumWeightedPegScore, getPegIncidentCoverage, lastPricedAtSec,
} from "@shared/lib/peg-score";
import { getReferenceMarket } from "@shared/lib/reference-market-hours";
import { parseDirectMetalReferences } from "./reference-evidence";
import {
  computeReportCardsRegistryFingerprint,
  computeRedemptionPayloadFingerprint,
  projectReportCardsFixedInputMethodologyVersions,
} from "@shared/lib/report-cards-fixed-input-identity";
import type { DexDeploymentSupplyCoverage } from "../report-cards-fixed-input";
import { chainSplitRowsSha256, type ChainSplitProvenance } from "./supply-attribution-source-contract";
import { readNativeChainPartition } from "../pegged-asset";
import { ChainPartitionProvenanceSchema, type StablecoinData } from "@shared/types/supply";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { DepegEvent, PegSummaryCoin } from "@shared/types/peg";
import { PROTOCOL_REDEEM_SOURCE } from "../authoritative-price-sources/constants";
import { summarizeCollateralDriftFromLiveReserveMap } from "../collateral-drift";
import type { StablecoinsCacheLoadResult } from "../stablecoins-cache";
import { derivePegAnalyticsSnapshot } from "../peg-analytics";
import { EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL, rowToPublicDepegEvent } from "../depeg-event-projection";
import type { DepegRow } from "../depeg-helpers";
import { getCaches } from "../db-cache";
import { getPriceCache } from "../price-cache";
import { getFxRatesMetaKey, hydrateFxRateState } from "../fx-rate-state";
import { parseJson } from "../json-parse";
import {
  loadReportCardsSnapshotInputs,
  type ReportCardsInputFreshness,
} from "../report-cards-snapshot-inputs";
import {
  buildNavPriceById,
  buildExitOutputPriceById,
  loadExactDexPublicationGeneration,
  resolveExactRedemptionPublicationGeneration,
} from "../report-cards-snapshot";
import {
  computeNativeDexLiquidityPayloadFingerprint,
  normalizeNativeV9Input,
  type NativeDexLiquidityRow,
  type NativeSafetyScoreV9Input,
} from "./native-input";
import type { SafetyScoreV9PegProvenanceSource } from "./peg-provenance";
import { loadReportCardEvidenceJournalByIdV1 } from "../report-card-evidence-journal-store";
import { createRuntimeGapVerdict } from "./fact-set-context";
import type { PipelineGapByAssetId } from "@shared/lib/report-cards-fixed-input-identity";
import type { ReportCardEvidenceJournalByIdV1 } from "@shared/lib/report-card-evidence-journal";
import { compareCodeUnits } from "@shared/lib/compare";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import type { LenderBookCandidate } from "../live-reserves/store";
import { assessConsumedRedemptionReserves } from "../accepted-reserve-generation";
import { logWorkerEvent } from "../structured-log";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import type { DexLiquidityRowQuarantineReason } from "../dex-liquidity";
import { captureRedemptionReserveQuarantine } from "./redemption-reserve-quarantine";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import {
  canonicalizeLenderBookObservation, deriveLenderBookObservationIdentity, lenderBookAdmissionReason,
  resolveLenderTokenIds, supportsLenderBookObservation,
} from "@shared/lib/safety-score-v9/lender-book-registry";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import {
  LenderBookFailedAttemptSchema, LenderBookObservationSchema, LenderCollateralBackingSchema, type LenderCollateralBacking,
} from "@shared/types/safety-score-v9-lender-book";
import type { LiveReserveSnapshotProvenance } from "@shared/types/safety-score-v9-reserve-scope";
import { loadSafetyScoreV9LenderCollateralState } from "./accepted-projection-readers";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "./consumer-freshness";
import {
  overlayFreshMeasuredDexRoutes,
  type V9MeasuredRouteOverlay,
  type V9MeasuredRouteOverlaySources,
} from "./measured-route-overlay";

/**
 * A published DEX row the snapshot reader quarantined stays in the cohort as a
 * named technical gap; the other assets keep their capture (R8, ADR-35).
 */
function captureDexLiquidityQuarantine(args: {
  assetId: string;
  reason: DexLiquidityRowQuarantineReason;
  generationId: string;
  observedAtSec: number;
  clockSec: number;
}): PipelineGapByAssetId[string][number] {
  return createRuntimeGapVerdict({
    assetId: args.assetId,
    scope: { pillar: "exit", componentKey: "exit-routes", factorKey: null,
      routeKey: null, exposureId: null, requiredDatum: "exit-routes" },
    sourceId: "report-cards-dex-liquidity-row-admission",
    sourceGenerationId: args.generationId,
    observedAtSec: args.observedAtSec, asOfSec: args.clockSec,
    producerState: "producer-failed",
    rejectionCode: `dex-liquidity-row-${args.reason}`,
    reason: `The published DEX liquidity row failed reader admission: ${args.reason}.`,
  });
}

/**
 * Split lineage from each accepted stablecoins asset packet: the
 * original on-chain split read clock and carry state, bound to this packet's
 * generation and exact captured chain rows. Absent provenance stays absent and
 * malformed provenance is withheld by name; an aggregate clock never stands in.
 */
export function captureChainSplitProvenance(
  peggedAssets: readonly (Pick<StablecoinData, "id"> & Partial<StablecoinData>)[],
  chainCirculatingById: Readonly<Record<string, Record<string, { current: number }>>>,
  sourceUpdatedAtSec: number,
  clockSec: number,
): { chainSplitProvenanceById: Record<string, ChainSplitProvenance>; rejectedAssetIds: string[] } {
  const chainSplitProvenanceById: Record<string, ChainSplitProvenance> = {};
  const rejectedAssetIds: string[] = [];
  for (const asset of peggedAssets) {
    if (asset.chainPartition === undefined && asset.nativeChainPartition === undefined) continue;
    const partition = asset.nativeChainPartition !== undefined
      ? readNativeChainPartition(asset)
      : asset.supplySource === "coingecko-fallback" && ChainPartitionProvenanceSchema.safeParse(asset.chainPartition).data;
    const rows = chainCirculatingById[asset.id];
    const digest = rows && Object.keys(rows).length ? chainSplitRowsSha256(rows) : null;
    // updatedAt identifies sync start. A genuine leg may have been read later in that run.
    if (!partition || !digest || !Number.isSafeInteger(clockSec) || !Number.isSafeInteger(sourceUpdatedAtSec) || sourceUpdatedAtSec < 0 ||
        sourceUpdatedAtSec > clockSec || partition.observedAt > clockSec ||
        (partition.basis === "onchain-native" && partition.chainRowsSha256 !== digest)) {
      rejectedAssetIds.push(asset.id);
      continue;
    }
    chainSplitProvenanceById[asset.id] = {
      basis: partition.basis,
      admission: partition.admission,
      originalSplitSec: partition.observedAt,
      sourceUpdatedAtSec,
      chainRowsSha256: digest,
    };
  }
  return { chainSplitProvenanceById, rejectedAssetIds: rejectedAssetIds.sort(compareCodeUnits) };
}

/** The depegs of the named coins that ended after `fromSec`, but too long ago for today's peg analytics. */
async function loadAgedOutDepegEvents(db: D1Database, stablecoinIds: readonly string[], fromSec: number, clockSec: number): Promise<DepegEvent[]> {
  const { results } = await db.prepare(`SELECT /* pharos:safety-score-v9:aged-out-depeg-events */ * FROM depeg_events_with_provenance
     WHERE stablecoin_id IN (SELECT value FROM json_each(?)) AND ended_at > ? AND ended_at <= ? AND ${EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL}`)
    .bind(JSON.stringify(stablecoinIds), fromSec, clockSec - PEG_SCORE_LOOKBACK_SEC).all<DepegRow>();
  return results.map((row) => rowToPublicDepegEvent(row, new Map()));
}

/** Freeze actual failed attempts; a configured/missing row alone is not a failure proof. */
export function captureReservePipelineGaps(
  journal: ReportCardEvidenceJournalByIdV1,
  liveReserveMap: ReadonlyMap<string, unknown>, clockSec: number,
): PipelineGapByAssetId {
  const rows: PipelineGapByAssetId = {};
  for (const [assetId, attempts] of Object.entries(journal)) {
    if (liveReserveMap.has(assetId)) continue;
    let latest: typeof attempts[number] | undefined;
    for (const attempt of attempts) {
      if (!latest || attempt.completedAtSec > latest.completedAtSec ||
          (attempt.completedAtSec === latest.completedAtSec && compareCodeUnits(attempt.attemptId, latest.attemptId) < 0)) latest = attempt;
    }
    if (!latest || latest.attemptCode !== "reserve.collector.attempted" ||
        !latest.admissionCode.startsWith("reserve.admission.rejected-")) continue;
    rows[assetId] = [createRuntimeGapVerdict({
      assetId, scope: { pillar: "backing", componentKey: "reserve-composition", factorKey: null,
        routeKey: null, exposureId: null, requiredDatum: "reserve-composition" },
      sourceId: latest.sourceId, sourceGenerationId: latest.attemptId,
      observedAtSec: latest.completedAtSec, asOfSec: clockSec,
      producerState: latest.admissionCode === "reserve.admission.rejected-sidecar-mismatch" ? "config-mismatch"
        : latest.admissionCode === "reserve.admission.rejected-stale" ? "stale-producer" : "producer-failed",
      rejectionCode: latest.admissionCode, reason: latest.admissionCode,
      contentSha256: latest.admissionCode === "reserve.admission.rejected-sidecar-mismatch"
        ? latest.sidecarMaterializationSha256 : latest.contentSha256,
    })];
  }
  return rows;
}

export interface BuildNativeSafetyScoreV9CaptureOptions {
  /**
   * Producer generation the scheduler observed before invoking the capture. A
   * mismatch means the DEX lane advanced mid-run and the capture would bind a
   * generation the compute cron will immediately reject.
   */
  expectedDexGenerationId?: string;
  preloadedStablecoinsCache?: StablecoinsCacheLoadResult;
  /**
   * Measured-execution reads for the expired-route overlay, supplied by the cron caller. Absent, expired
   * embedded routes stay as published and the overlay reports them unconfigured.
   */
  measuredRouteOverlaySources?: V9MeasuredRouteOverlaySources;
}

export interface NativeSafetyScoreV9Capture {
  input: NativeSafetyScoreV9Input;
  /** Ephemeral raw peg evidence for the seed; never serialized into the input. */
  v9PegProvenanceSource: SafetyScoreV9PegProvenanceSource;
  completeness: {
    expectedCount: number;
  };
  /** Which expired embedded measured DEX routes were replaced by newer verified quotes (Decision A7). */
  measuredRouteOverlay: V9MeasuredRouteOverlay;
}

/** Diagnostics only. Count consumed rows after quarantine, never lender-book availability markers. */
export function summarizeRedemptionGenerationSkew(input: NativeSafetyScoreV9Input) {
  const { updatedAtSec, generationId } = input.v9PublicationInputHealth.redemption;
  const skewSec = updatedAtSec == null ? null : input.clockSec - updatedAtSec;
  const rows = Object.values(input.redemptionBackstopMap);
  let comparedReserveAssets = 0;
  let differingReserveAttempts = 0;
  let reserveGenerationId: string | null = null;
  for (const row of rows) {
    if (!row.reserveInput) continue;
    reserveGenerationId = row.reserveInput.generationId;
    const attemptId = input.liveReserveProvenanceMap[row.stablecoinId]?.attemptId;
    if (attemptId == null || row.reserveInput.attemptId == null) continue;
    comparedReserveAssets++;
    if (attemptId !== row.reserveInput.attemptId) differingReserveAttempts++;
  }
  return {
    captureGenerationId: input.baseInputGenerationId, scoringClockSec: input.clockSec,
    redemptionGenerationId: generationId, redemptionUpdatedAtSec: updatedAtSec, reserveGenerationId,
    skewSec, affectedAssetCount: skewSec == null ? null : skewSec === 0 ? 0 : rows.length,
    comparedReserveAssets, differingReserveAttempts: comparedReserveAssets ? differingReserveAttempts : null,
  };
}

function freshnessAtClock(
  entry: ReportCardsInputFreshness["dexLiquidity"],
  clockSec: number,
  lane: "DEX liquidity" | "redemption backstops",
): ReportCardsInputFreshness["dexLiquidity"] {
  if (entry.updatedAt != null && entry.updatedAt > clockSec) {
    throw new Error(
      `Native V9 capture ${lane} producer timestamp ${entry.updatedAt} is later than scoring clock ${clockSec}`,
    );
  }
  return {
    ...entry,
    ageSeconds: entry.updatedAt == null ? null : clockSec - entry.updatedAt,
  };
}

/**
 * Subset the accepted collateral inventory using current-registry token identities.
 */
export async function captureLenderCollateralBacking(
  db: D1Database,
  provenanceMap: ReadonlyMap<string, LiveReserveSnapshotProvenance>,
  registryFingerprint: string,
  clockSec: number,
): Promise<LenderCollateralBacking> {
  const tokenIds = resolveLenderTokenIds(ACTIVE_STABLECOINS.flatMap((coin) =>
    (coin.contracts ?? []).map((contract) => ({ assetId: coin.id, chain: contract.chain, address: contract.address })),
  ));
  const requiredTokens = new Set<string>();
  for (const [assetId, provenance] of provenanceMap) {
    if (!supportsLenderBookObservation(ACTIVE_META_BY_ID.get(assetId)?.liveReservesConfig)) continue;
    const parsed = LenderBookObservationSchema.safeParse(canonicalizeLenderBookObservation(provenance.lenderBookObservation));
    if (!parsed.success || parsed.data.assetId !== assetId || parsed.data.status !== "ok") continue;
    for (const deployment of parsed.data.deployments) {
      for (const market of deployment.markets) requiredTokens.add(`${deployment.chain}:${market.collateralToken}`);
    }
  }
  const tokenToAssetId: Record<string, string> = {};
  for (const key of [...requiredTokens].sort(compareCodeUnits)) {
    const ids = tokenIds.get(key);
    if (ids?.length === 1) tokenToAssetId[key] = ids[0]!;
  }
  const unavailable = (reason: NonNullable<LenderCollateralBacking["reason"]>): LenderCollateralBacking =>
    LenderCollateralBackingSchema.parse({
      schemaVersion: 1, status: "unavailable", reason,
      publicationGenerationId: null, publishedAtSec: null, policyDigest: null, evaluationBuildDigest: null,
      registryFingerprint, maxAgeSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC, tokenToAssetId, byAssetId: {},
    });
  try {
    // One bounded D1-backed source read; no RPC, API fetch or score evaluation.
    const state = await loadSafetyScoreV9LenderCollateralState(db);
    if (state.kind !== "accepted") return unavailable("accepted-source-unavailable");
    const { projection, health } = state;
    if (health.status !== "current") return unavailable("accepted-source-held");
    if (!Number.isSafeInteger(clockSec) || clockSec < 0 ||
        !Number.isSafeInteger(projection.publishedAtSec) || projection.publishedAtSec < 0 ||
        !Number.isSafeInteger(health.attemptedAtSec) || health.attemptedAtSec < 0) return unavailable("malformed");
    if (projection.publishedAtSec > clockSec || health.attemptedAtSec > clockSec) return unavailable("future-dated");
    if (clockSec - projection.publishedAtSec > SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC) {
      return unavailable("accepted-source-stale");
    }
    const requiredIds = new Set(Object.values(tokenToAssetId));
    const byAssetId: LenderCollateralBacking["byAssetId"] = {};
    for (const id of requiredIds) {
      const row = projection.byAssetId[id];
      if (row) byAssetId[id] = row;
    }
    return LenderCollateralBackingSchema.parse({
      schemaVersion: 1, status: "ok", reason: null,
      publicationGenerationId: projection.safetyScoreIdentity.publicationGenerationId, publishedAtSec: projection.publishedAtSec,
      policyDigest: projection.safetyScoreIdentity.policyDigest, evaluationBuildDigest: projection.safetyScoreIdentity.evaluationBuildDigest,
      registryFingerprint, maxAgeSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC, tokenToAssetId,
      byAssetId: Object.fromEntries(Object.entries(byAssetId).sort(([a], [b]) => compareCodeUnits(a, b))),
    });
  } catch {
    return unavailable("accepted-source-unavailable");
  }
}

function captureIndependentLenderBook(
  coin: StablecoinMeta,
  candidate: LenderBookCandidate,
  clockSec: number,
): LiveReserveSnapshotProvenance | null {
  const policy = V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook;
  const book = candidate.lenderBookObservation;
  if (!Number.isSafeInteger(candidate.fetchedAt) || candidate.fetchedAt > clockSec || book?.status !== "ok" ||
      lenderBookAdmissionReason(book, coin.id, clockSec, policy) !== null) return null;
  const contracts = coin.contracts ?? [];
  if (book.deployments.length !== contracts.length || book.deployments.some(deployment =>
    !contracts.some(contract => contract.chain === deployment.chain && canonicalEvmAddress(contract.address) === deployment.vault))) return null;

  const failure = candidate.lenderBookLatestAttemptFailure;
  if (failure !== undefined) {
    if (!LenderBookFailedAttemptSchema.safeParse(failure).success || failure.assetId !== coin.id ||
        failure.acquiredAtSec < book.acquiredAtSec || failure.acquiredAtSec > clockSec || failure.maxAgeSec !== book.maxAgeSec) return null;
    const identity = deriveLenderBookObservationIdentity(failure);
    if (failure.contentSha256 !== identity.contentSha256 || failure.sourceGenerationId !== identity.sourceGenerationId) return null;
  }
  // The book carries its own original clocks. No composition fetch contributes to reserve freshness.
  return {
    source: "morpho-lender-book", fetchedAt: 0, lenderBookObservation: book,
    ...(failure === undefined ? {} : { lenderBookLatestAttemptFailure: failure }),
  };
}

/** New captures name missing outcomes; retained captures are never backfilled. */
function captureLenderBookOutcomes(
  provenanceMap: ReadonlyMap<string, LiveReserveSnapshotProvenance>,
  clockSec: number,
  candidates?: ReadonlyMap<string, LenderBookCandidate>,
): Map<string, LiveReserveSnapshotProvenance> {
  const captured = new Map(provenanceMap);
  const policy = V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook;
  for (const coin of ACTIVE_STABLECOINS) {
    if (!supportsLenderBookObservation(coin.liveReservesConfig)) continue;
    const assetId = coin.id;
    const candidate = candidates?.get(assetId);
    const provenance = captured.get(assetId) ?? (candidate && captureIndependentLenderBook(coin, candidate, clockSec));
    if (provenance?.lenderBookObservation !== undefined) {
      captured.set(assetId, provenance);
      continue;
    }
    const payload = {
      schemaVersion: 1 as const, assetId, acquiredAtSec: clockSec, maxAgeSec: policy.observationMaxAgeSec,
      status: "unavailable" as const, reason: "missing-observation" as const,
      failedDeploymentKey: null, deployments: null,
    };
    captured.set(assetId, {
      // Availability is not a reserve observation; never freshen source clocks.
      ...(provenance ?? { source: "morpho-lender-book:capture-availability", fetchedAt: 0 }),
      lenderBookObservation: LenderBookObservationSchema.parse({ ...payload, ...deriveLenderBookObservationIdentity(payload) }),
    });
  }
  return captured;
}

type PegWrapperMeta = Pick<StablecoinMeta, "variantOf" | "variantKind" | "pegReferenceId" | "flags">;

/**
 * Reviewed 1:1 wrappers publish the tracked parent's admitted current peg
 * observation instead of a nominal reference.
 *
 * A `pure-wrapper` is a fixed-unit claim on its parent, so the parent's
 * observed market deviation is the wrapper's own deviation: inheriting it
 * measures the claim and never turns par into an observation. The lane is one
 * hop, fail-closed, and applies only when both rows exist in this capture, the
 * parent row is currently observed against the same non-blank peg type, and
 * the child row was published as an explicit current-price failure. Anything
 * else leaves the row exactly as the producer published it, so a missing peg
 * fact keeps its cause-A reason (`peg-nominal-reference-only` /
 * `peg-current-price-unavailable`) instead of gaining an unproved value.
 */
export function inheritPureWrapperPegObservations(
  pegDataById: ReadonlyMap<string, PegSummaryCoin>,
  metaById: ReadonlyMap<string, PegWrapperMeta>,
): Map<string, PegSummaryCoin> {
  const rows = new Map(pegDataById);
  for (const [assetId, row] of pegDataById) {
    const meta = metaById.get(assetId);
    if (!meta || meta.flags.navToken === true || meta.variantKind !== "pure-wrapper") continue;
    // The registry relationship is the review that makes a 1:1 price claim:
    // both fields must agree on one active parent.
    const parentId = meta.pegReferenceId;
    if (parentId === undefined || parentId === assetId || meta.variantOf !== parentId) continue;
    if (row.currentDeviationBps !== null || row.currentPriceUnavailable !== true || row.pegScore === null ||
        row.priceObservedAt === null || row.admittedDeviationBps === null ||
        (row.referenceAdmission && row.referenceAdmission.status !== "admitted")) continue;
    const parent = pegDataById.get(parentId);
    if (!parent || parent.currentDeviationBps === null || parent.currentPriceUnavailable === true || parent.priceObservedAt === null) continue;
    if (parent.pegReference == null || row.pegType === "" || parent.pegType === "" ||
        row.pegType !== parent.pegType || row.pegCurrency !== parent.pegCurrency) continue;
    const { currentPriceUnavailable: _unavailable, nominalPriceReference: _nominal, priceObservedAt: _childClock, ...rest } = row;
    rows.set(assetId, {
      ...rest,
      pegType: parent.pegType,
      currentDeviationBps: parent.currentDeviationBps,
      pegReference: parent.pegReference,
      ...(parent.price !== undefined ? { price: parent.price } : {}),
      priceSource: parent.priceObservedAt === undefined ? PROTOCOL_REDEEM_SOURCE : parent.priceSource,
      ...(parent.priceObservedAt === undefined ? {} : { priceObservedAt: parent.priceObservedAt }),
      priceObservedAtMode: parent.priceObservedAt === undefined ? parent.priceObservedAtMode ?? "upstream" : parent.priceObservedAtMode,
    });
  }
  return rows;
}

async function loadSafetyDirectMetalReferences(db: D1Database) {
  const metaKey = getFxRatesMetaKey();
  const rows = await getCaches(db, ["fx-rates", metaKey]);
  const rates = rows.get("fx-rates");
  const meta = rows.get(metaKey);
  if (!meta) return undefined;
  const decoded = parseJson(meta.value);
  if (!decoded.ok || !decoded.value || typeof decoded.value !== "object" || Array.isArray(decoded.value)) {
    return { updatedAt: meta.updatedAt, references: {} };
  }
  if (!("directMetalReferences" in decoded.value)) return undefined;
  const references = hydrateFxRateState(rates ?? null, meta)?.metadataIdentity === "verified"
    ? parseDirectMetalReferences(decoded.value.directMetalReferences) : undefined;
  return { updatedAt: meta.updatedAt, references: references ?? {} };
}

/**
 * Captures the exact native V9 scoring input straight from its producers.
 *
 * This deliberately never calls `buildLiveReportCards`: the V8 report-card
 * projection is not on the V9 publication path, and running it only to throw
 * the cards away is what forced the capture to carry the bluechip, blacklist,
 * and collateral-drift fields the V9 compiler never reads.
 *
 * The prepare cron publishes peg analytics between loading these sources and
 * building the capture, before the later DEX validation can reject it.
 */
export async function loadNativeSafetyScoreV9CaptureSources(
  db: D1Database,
  options: BuildNativeSafetyScoreV9CaptureOptions = {},
) {
  const snapshot = await loadReportCardsSnapshotInputs(db, {
    ...(options.preloadedStablecoinsCache
      ? { preloadedStablecoinsCache: options.preloadedStablecoinsCache }
      : {}),
  });

  const { stablecoinsCached } = snapshot;

  const peggedAssets: StablecoinData[] = stablecoinsCached.payload.peggedAssets;
  const fxFallbackRates = stablecoinsCached.payload.fxFallbackRates;

  // Nav-inclusive so the published peg-analytics cache can serve peg-summary
  // (which needs nav tokens); the capture filters nav entries back out.
  const [pegAnalytics, directMetalReferenceGeneration] = await Promise.all([
    derivePegAnalyticsSnapshot(db, {
      peggedAssets, fxFallbackRates, fxReferenceObservations: stablecoinsCached.payload.fxReferenceObservations,
      missingPriceObservedAtIds: stablecoinsCached.missingPriceObservedAtIds,
      methodologyAsOf: stablecoinsCached.updatedAt, includeNavTokens: true, allowCorruptRecovery: true,
    }),
    loadSafetyDirectMetalReferences(db).catch(() => null),
  ]);
  return { snapshot, peggedAssets, pegAnalytics, directMetalReferenceGeneration };
}

export async function buildNativeSafetyScoreV9Capture(
  db: D1Database,
  sources: Awaited<ReturnType<typeof loadNativeSafetyScoreV9CaptureSources>>,
  options: BuildNativeSafetyScoreV9CaptureOptions = {},
): Promise<NativeSafetyScoreV9Capture> {
  const {
    stablecoinsCached,
    dexLiquiditySnapshot,
    redemptionBackstopMap: readRedemptionBackstopMap,
    redemptionSnapshotProvenance,
    liveReserveMap,
    liveReserveProvenanceMap,
    lenderBookCandidatesById,
    liquidityStale,
    redemptionStale: readRedemptionStale,
    inputFreshness,
    v9PublicationInputHealth,
  } = sources.snapshot;
  const { peggedAssets, pegAnalytics, directMetalReferenceGeneration } = sources;

  const clockSec = pegAnalytics.nowSec;
  // Only a legacy producer omits the field. Unreadable or future evidence proves no benchmark.
  let directMetalReferences = directMetalReferenceGeneration?.references;
  if (directMetalReferenceGeneration === null || (directMetalReferenceGeneration && directMetalReferenceGeneration.updatedAt > clockSec)) {
    directMetalReferences = {};
  }
  const registryFingerprint = computeReportCardsRegistryFingerprint();
  const capturedReserveProvenanceMap = captureLenderBookOutcomes(liveReserveProvenanceMap, clockSec, lenderBookCandidatesById);
  const lenderCollateralBacking = await captureLenderCollateralBacking(db, capturedReserveProvenanceMap, registryFingerprint, clockSec);
  const nonNavPegDataById = new Map(
    [...pegAnalytics.pegDataById].filter(([id]) => ACTIVE_META_BY_ID.get(id)?.flags.navToken !== true),
  );
  const scoringInputFreshness: ReportCardsInputFreshness = {
    dexLiquidity: freshnessAtClock(inputFreshness.dexLiquidity, clockSec, "DEX liquidity"),
    redemptionBackstops: freshnessAtClock(inputFreshness.redemptionBackstops, clockSec, "redemption backstops"),
  };
  const consumedReserves = v9PublicationInputHealth.redemption.state === "current"
    ? assessConsumedRedemptionReserves(Object.values(readRedemptionBackstopMap), redemptionSnapshotProvenance.runMetadata, redemptionSnapshotProvenance.latestUpdatedAt ?? 0, clockSec)
    : null;
  const consumedInputUnavailable = v9PublicationInputHealth.redemption.state === "unavailable" || consumedReserves?.state === "unavailable";
  const consumedInputFresh = v9PublicationInputHealth.redemption.state === "not-applicable" || consumedReserves?.state === "fresh";
  const redemptionOutputExpired = scoringInputFreshness.redemptionBackstops.ageSeconds != null && scoringInputFreshness.redemptionBackstops.ageSeconds > CRON_INTERVALS["sync-redemption-backstops"] * 2;
  // An asset whose consumed reserve evidence lost admission at the scoring clock
  // loses its redemption row alone (R8); every other asset keeps the producer run.
  const quarantined = consumedReserves?.quarantined ?? {};
  const admittedRedemptionRows = Object.entries(readRedemptionBackstopMap).filter(([stablecoinId]) => !(stablecoinId in quarantined));
  const allRowsQuarantined = Object.keys(readRedemptionBackstopMap).length > 0 && admittedRedemptionRows.length === 0;
  const redemptionStale = readRedemptionStale || scoringInputFreshness.redemptionBackstops.stale || redemptionOutputExpired || !consumedInputFresh || allRowsQuarantined;
  if (redemptionStale) scoringInputFreshness.redemptionBackstops.stale = true;
  if (!redemptionStale && Object.keys(quarantined).length > 0) {
    logWorkerEvent({ scope: "lib", level: "warn", event: "v9-capture-redemption-reserve-quarantine",
      message: "Safety Score v9 capture quarantined redemption rows with inadmissible consumed reserve evidence",
      runId: redemptionSnapshotProvenance.runId ?? null, metadata: { quarantined } });
  }
  if (!redemptionStale && consumedReserves?.carriedForward) {
    logWorkerEvent({ scope: "lib", level: "info", event: "v9-capture-redemption-reserve-carried-forward",
      message: "Safety Score v9 capture carried forward consumed reserve evidence within the redemption run budget",
      runId: redemptionSnapshotProvenance.runId ?? null, metadata: { carriedForward: consumedReserves.carriedForward } });
  }
  const redemptionBackstopMap = redemptionStale ? {} : Object.fromEntries(
    admittedRedemptionRows.map(([id, entry]) => [id, projectMentoMarketPhase(entry, clockSec)] as const),
  );

  const activeDepegPeakBpsById = new Map<string, number>();
  const activeDiscountPeakBpsById: Record<string, number | null> = {};
  const pegEvidenceById: NonNullable<NativeSafetyScoreV9Input["pegEvidenceById"]> = {};

  const dexPublication = await loadExactDexPublicationGeneration(db);
  if (options.expectedDexGenerationId !== undefined && dexPublication.generationId !== options.expectedDexGenerationId) {
    throw new Error(
      `V9 input captured DEX generation ${dexPublication.generationId}; expected ${options.expectedDexGenerationId}`,
    );
  }
  if (scoringInputFreshness.dexLiquidity.updatedAt !== dexPublication.updatedAt) {
    throw new Error(
      `Native V9 capture DEX freshness ${scoringInputFreshness.dexLiquidity.updatedAt} does not match active generation ${dexPublication.updatedAt}`,
    );
  }

  const dexLiqMap: Record<string, NativeDexLiquidityRow> = {};
  const dexQuarantinedAssetIds: Array<{ assetId: string; reason: DexLiquidityRowQuarantineReason }> = [];
  const dexDeploymentSupplyCoverageById: NativeSafetyScoreV9Input["dexDeploymentSupplyCoverageById"] = {};
  const dexMethodologyVersions = new Set<string>();
  for (const coin of ACTIVE_STABLECOINS) {
    const row = dexLiquiditySnapshot.map[coin.id];
    if (!row) {
      const quarantine = dexLiquiditySnapshot.quarantined?.[coin.id];
      if (quarantine) {
        // The reader rejected the row's evidence, not the asset's identity. Keep
        // an evidence-free row so the native input still covers the cohort and
        // the compiler reads DEX evidence as unavailable, never zero (R1/R2, R8).
        const methodologyVersion = quarantine.methodologyVersion?.trim();
        if (methodologyVersion) dexMethodologyVersions.add(methodologyVersion);
        dexQuarantinedAssetIds.push({ assetId: coin.id, reason: quarantine.reason });
        dexLiqMap[coin.id] = { updatedAt: dexPublication.updatedAt };
        continue;
      }
      throw new Error(`Native V9 capture has no in-memory DEX row for ${coin.id}`);
    }
    const methodologyVersion = (row as typeof row & { methodologyVersion?: string }).methodologyVersion?.trim();
    if (!methodologyVersion) {
      throw new Error(`Native V9 capture has no persisted DEX methodology for ${coin.id}`);
    }
    dexMethodologyVersions.add(methodologyVersion);
    // Producer methodology stays in `inputMethodologyVersions`; the row itself
    // carries only what the V9 exit compiler reads.
    dexLiqMap[coin.id] = {
      updatedAt: dexPublication.updatedAt,
      ...(row.exitRouteObservations !== undefined ? { exitRouteObservations: row.exitRouteObservations } : {}),
      ...(row.exitRouteObservationCoverage !== undefined
        ? { exitRouteObservationCoverage: row.exitRouteObservationCoverage }
        : {}),
    };
    const coverage = (row as typeof row & { deploymentSupplyCoverage?: DexDeploymentSupplyCoverage })
      .deploymentSupplyCoverage;
    if (coverage) dexDeploymentSupplyCoverageById[coin.id] = coverage;
  }
  if (dexMethodologyVersions.size !== 1) {
    throw new Error(`Native V9 capture spans ${dexMethodologyVersions.size} DEX methodologies`);
  }
  // Runs before the DEX payload fingerprint so the bound input names exactly the routes it scores. The
  // overlay writes `dexLiqMap` only after every route resolved, so a failure leaves the published routes.
  const measuredRouteOverlay = await overlayFreshMeasuredDexRoutes({
    dexLiqMap,
    clockSec,
    ...(options.measuredRouteOverlaySources ? { sources: options.measuredRouteOverlaySources } : {}),
  });

  const redemptionUpdatedAt = scoringInputFreshness.redemptionBackstops.updatedAt;
  const redemptionGenerationId = resolveExactRedemptionPublicationGeneration({
    entries: Object.values(redemptionBackstopMap),
    freshnessUpdatedAt: redemptionUpdatedAt,
    stale: redemptionStale,
    runId: redemptionSnapshotProvenance.runId,
    methodologyVersion: redemptionSnapshotProvenance.methodologyVersion,
  });

  const activeAssetIds = ACTIVE_STABLECOINS.map((coin) => coin.id).sort();
  const reserveJournal = await loadReportCardEvidenceJournalByIdV1(db, activeAssetIds, clockSec);
  const pipelineGapByAssetId = captureReservePipelineGaps(reserveJournal, liveReserveMap, clockSec);
  for (const { assetId, reason } of dexQuarantinedAssetIds) {
    (pipelineGapByAssetId[assetId] ??= []).push(captureDexLiquidityQuarantine({
      assetId, reason, generationId: dexPublication.generationId,
      observedAtSec: Math.min(dexPublication.updatedAt, clockSec), clockSec,
    }));
  }
  if (!redemptionStale) {
    for (const [assetId, reason] of Object.entries(quarantined)) {
      const routeFamily = getRedemptionBackstopConfig(assetId)?.routeFamily;
      if (!routeFamily || !activeAssetIds.includes(assetId)) continue;
      (pipelineGapByAssetId[assetId] ??= []).push(captureRedemptionReserveQuarantine({
        assetId, redemptionGenerationId, routeFamily, reason, clockSec,
      }));
    }
  }

  // Collateral drift itself keeps running in the reserve/status lane; only the
  // capture of its diagnostic output drops. The fallback list stays: the V9
  // backing compiler reads it.
  const { fallbackCoins: liveToFallbackCoins } = summarizeCollateralDriftFromLiveReserveMap(liveReserveMap);

  const referenceAdmissionEnabled = stablecoinsCached.payload.fxReferenceObservations !== undefined;
  const ownPegRows = new Map(
    [...nonNavPegDataById].map(([assetId, row]) => {
      const packet = pegAnalytics.admittedPegById?.get(assetId);
      const admission = packet?.admission ?? row.referenceAdmission;
      const legacyFxReference = pegAnalytics.legacyFxReferenceIds?.has(assetId) === true && admission === undefined &&
        row.admittedDeviationBps === undefined;
      const needsAdmission = !legacyFxReference && getReferenceMarket(row.pegCurrency) !== null &&
        (referenceAdmissionEnabled || admission !== undefined || row.admittedDeviationBps !== undefined);
      const admittedDeviationBps = packet?.deviationBps ?? null;
      const evidence = {
        ...pegEvidenceById[assetId],
        ...(pegAnalytics.lastAffectedAtById?.has(assetId) ? { lastAffectedAtSec: pegAnalytics.lastAffectedAtById.get(assetId) } : {}),
        ...(pegAnalytics.lastUncertainAffectedAtById?.has(assetId) ? { lastUncertainAffectedAtSec: pegAnalytics.lastUncertainAffectedAtById.get(assetId) } : {}),
        ...(legacyFxReference ? { legacyFxReference: true as const } : {}),
        ...(needsAdmission ? { admittedDeviationBps } : {}),
        ...(admission ? { referenceAdmission: admission } : {}),
      };
      if (Object.keys(evidence).length) pegEvidenceById[assetId] = evidence;
      return [assetId, needsAdmission ? {
        ...row, currentDeviationBps: admittedDeviationBps, admittedDeviationBps,
        pegReference: packet?.reference ?? null,
        pegReferenceUnavailable: admittedDeviationBps === null,
      } : row];
    }),
  );
  const pegRows = inheritPureWrapperPegObservations(ownPegRows, ACTIVE_META_BY_ID);
  // A wrapper is priced by its parent, so its last admitted deviation is the parent's too when the parent has one.
  const heldDeviationById = new Map<string, LastAdmittedDeviation>();
  for (const [assetId, row] of pegRows) {
    if (resolveAdmittedLiveBlindOpenDeviationBps(row, clockSec) !== null) continue;
    const parentId = row === ownPegRows.get(assetId) ? undefined : ACTIVE_META_BY_ID.get(assetId)?.pegReferenceId;
    const last = (parentId === undefined ? undefined : pegAnalytics.lastAdmittedDeviations?.[parentId]) ?? pegAnalytics.lastAdmittedDeviations?.[assetId];
    const held = resolveHeldBlindOpenDeviation(pegAnalytics.eventsByCoin?.get(assetId) ?? [], last);
    if (held) heldDeviationById.set(assetId, held);
  }
  const scoredDeviationBps = (assetId: string, row: PegSummaryCoin | undefined): number | null =>
    resolveAdmittedLiveBlindOpenDeviationBps(row, clockSec) ?? heldDeviationById.get(assetId)?.deviationBps ?? null;
  for (const [assetId, row] of pegRows) {
    if (row === ownPegRows.get(assetId)) continue;
    const parentId = ACTIVE_META_BY_ID.get(assetId)?.pegReferenceId;
    const parentEvidence = parentId === undefined ? undefined : pegEvidenceById[parentId];
    if (parentEvidence?.referenceAdmission) pegEvidenceById[assetId] = {
      ...pegEvidenceById[assetId],
      referenceAdmission: parentEvidence.referenceAdmission,
      admittedDeviationBps: parentEvidence.admittedDeviationBps,
    };
    const wrapperEvents = pegAnalytics.eventsByCoin?.get(assetId) ?? [];
    const wrapperLiveDeviationBps = scoredDeviationBps(assetId, row);
    if (wrapperEvents.some((event) => event.endedAt === null)) {
      const recomputed = computePegScore(wrapperEvents, row.historyCoverage?.startedAt ?? null, clockSec, row.pegCurrency, wrapperLiveDeviationBps);
      pegRows.set(assetId, {
        ...row,
        pegScore: recomputed.pegScore,
        pegPct: recomputed.pegPct,
        severityScore: recomputed.severityScore,
        spreadPenalty: recomputed.spreadPenalty,
        eventCount: recomputed.eventCount,
        worstDeviationBps: recomputed.worstDeviationBps,
        activeDepeg: recomputed.activeDepeg,
        lastEventAt: recomputed.lastEventAt,
        unknownCoverageSeconds: recomputed.unknownCoverageSeconds,
      });
    }
  }
  // The same rule `computePegScore` applies: an audit-excluded event is not
  // scored evidence, so it can neither cap nor witness an open depeg.
  // Max |peak| over open, audit-eligible events: direction-agnostic, and the
  // consistency witness for the peg summary's own `activeDepeg`.
  // The discount-only peak covers the same assets as its witness, including
  // parents outside the scored peg rows that configured references inherit from.
  // A discount is a negative peak by sign only: historical `direction` labels
  // disagree with their own sign, and a premium must never cap. Every witness id
  // gets an entry (`null` = premiums only) so a missing entry stays detectable.
  for (const [stablecoinId, events] of pegAnalytics.eventsByCoin) {
    const pegRow = pegRows.get(stablecoinId) ?? pegAnalytics.pegDataById.get(stablecoinId);
    const openCandidates = events.filter((event) =>
      event.endedAt === null && isScoredPegEvent(event));
    if (openCandidates.length === 0) continue;
    const pegCurrency = pegRow?.pegCurrency ?? ACTIVE_META_BY_ID.get(stablecoinId)?.flags.pegCurrency;
    const liveDeviationBps = scoredDeviationBps(stablecoinId, pegRow);
    const liveContext: LiveBlindOpenContext | undefined =
      liveDeviationBps != null ? { liveDeviationBps, nowSec: clockSec, pegCurrency } : undefined;
    const openEvents = getPegIncidentCoverage(
      openCandidates,
      pegRow?.historyCoverage?.startedAt ?? clockSec,
      clockSec,
      pegCurrency,
      "history",
      liveContext,
    ).eligibleEvents;
    const activePeakBps = openEvents
      .reduce((max, event) => Math.max(max, Math.abs(event.peakDeviationBps)), 0);
    if (activePeakBps > 0) {
      activeDepegPeakBpsById.set(stablecoinId, activePeakBps);
      const discount = openEvents.filter((event) => event.peakDeviationBps < 0)
        .sort((left, right) => left.peakDeviationBps - right.peakDeviationBps || left.id - right.id)[0];
      activeDiscountPeakBpsById[stablecoinId] = discount ? -discount.peakDeviationBps : null;
      if (discount) pegEvidenceById[stablecoinId] = { ...pegEvidenceById[stablecoinId], activeDiscountEventId: discount.id };
    }
  }
  const pegDataById = Object.fromEntries(pegRows);
  // The directional peg input: the premium-weighted score the summary cannot
  // carry, plus the discount-only peak the active-depeg caps may read. Both use
  // exactly the tracking start and clock the row's own computePegScore did —
  // `historyCoverage.startedAt` *is* that resolved anchor (peg provenance
  // asserts the same equality), and `clockSec` is the peg-analytics clock.
  const pegPremiumWeight = V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegPremiumWeight;
  const directionalPegScoreById: Record<string, number | null> = {};
  // The price cache keeps the last dated, replay-safe price of a coin that has none now. An undated list price is not in it.
  // An open depeg whose live quote is not admitted (stale, cached, clockless) takes the same path.
  const unpricedIds = Object.entries(pegDataById).flatMap(([id, row]) => row.eventCount > 0 && (row.currentPriceUnavailable === true ||
    (resolveAdmittedLiveBlindOpenDeviationBps(row, clockSec) === null && pegAnalytics.eventsByCoin?.get(id)?.some((event) => event.endedAt === null))) ? [id] : []);
  const lastPriceById = unpricedIds.length > 0 ? await getPriceCache(db) : null;
  const lastPricedSecById = new Map(unpricedIds.map((id) => {
    const lastPrice = lastPriceById?.get(id);
    return [id, lastPricedAtSec(pegAnalytics.eventsByCoin?.get(id) ?? [], clockSec,
      heldDeviationById.get(id)?.observedAtSec ?? lastPrice?.observedAt ?? lastPrice?.updatedAt ?? 0)];
  }));
  const agedOutEvents = unpricedIds.length > 0
    ? await loadAgedOutDepegEvents(db, unpricedIds, Math.min(...lastPricedSecById.values()) - PEG_SCORE_LOOKBACK_SEC, clockSec) : [];
  for (const [stablecoinId, pegRow] of Object.entries(pegDataById)) {
    const events = pegAnalytics.eventsByCoin?.get(stablecoinId) ?? [];
    const trackingStartSec = pegRow.historyCoverage?.startedAt ?? null;
    // A premium weight of 1 is the public score. If it does not reproduce the
    // captured row, this capture bound the wrong window or clock for that asset,
    // so the directional score below could not be trusted either.
    const pegCurrency = pegRow.pegCurrency;
    const liveDeviationBps = scoredDeviationBps(stablecoinId, pegRow);
    const recomputedLegacyPegScore = computePremiumWeightedPegScore(events, trackingStartSec, clockSec, 1, pegCurrency, liveDeviationBps);
    if (recomputedLegacyPegScore !== pegRow.pegScore) {
      throw new Error(
        `Directional peg input for ${stablecoinId} recomputes peg score ${recomputedLegacyPegScore} at tracking start ${trackingStartSec}; the captured peg row reports ${pegRow.pegScore}`,
      );
    }
    directionalPegScoreById[stablecoinId] = computePremiumWeightedPegScore(
      events, trackingStartSec, clockSec, pegPremiumWeight, pegCurrency, liveDeviationBps,
    );
    const lastPricedSec = lastPricedSecById.get(stablecoinId);
    let lastPriced: Parameters<typeof computeKeptPenaltyPegScore>[5];
    if (lastPricedSec !== undefined) {
      const windowStartSec = lastPricedSec - PEG_SCORE_LOOKBACK_SEC;
      const windowEvents = [...events, ...agedOutEvents.filter((event) => event.stablecoinId === stablecoinId && event.endedAt! > windowStartSec)];
      const anchor = pegAnalytics.trackingAnchorById?.get(stablecoinId);
      const lastPrice = lastPriceById?.get(stablecoinId);
      const lastPegRef = pegCurrency === "USD"
        ? 1
        : pegRow.pegReference != null && Math.abs(pegRow.pegReference.asOf - lastPricedSec) <= DAY_SECONDS
          ? pegRow.pegReference.valueUsd
          : null;
      const rawLastDeviationBps = lastPrice && lastPegRef != null
        ? deriveDepegSignal(lastPrice.price, lastPegRef)?.bps ?? null
        : null;
      const lastLiveDeviationBps = heldDeviationById.get(stablecoinId)?.deviationBps ?? (lastPrice
        ? resolveAdmittedLiveBlindOpenDeviationBps(
            {
              currentDeviationBps: rawLastDeviationBps,
              priceSource: lastPrice.source,
              priceObservedAt: lastPrice.observedAt,
              priceObservedAtMode: lastPrice.observedAtMode,
            },
            lastPricedSec,
          )
        : null);
      if (pegRow.currentPriceUnavailable === true || lastLiveDeviationBps !== null) lastPriced = {
        sec: lastPricedSec,
        events: windowEvents,
        trackingStartSec: anchor === undefined ? trackingStartSec : coinTrackingStart(windowEvents, windowStartSec, anchor),
        ...(lastLiveDeviationBps !== null ? { liveDeviationBps: lastLiveDeviationBps } : {}),
      };
    }
    const keptPenalty = computeKeptPenaltyPegScore(events, trackingStartSec, clockSec, pegPremiumWeight, pegCurrency, lastPriced, liveDeviationBps);
    if (keptPenalty) pegEvidenceById[stablecoinId] = { ...pegEvidenceById[stablecoinId], keptPenalty };
  }
  const safetyScoreV9DirectionalPeg = {
    premiumWeight: pegPremiumWeight,
    pegScoreById: directionalPegScoreById,
    activeDiscountPeakBpsById,
  };
  const chainCirculatingById = Object.fromEntries(
    peggedAssets.map((asset) => [
      asset.id,
      // An unavailable chain observation (`current: null`) is absent from the V9 input, never a zero row.
      Object.fromEntries(
        Object.entries(asset.chainCirculating ?? {}).flatMap(([chain, bucket]): [string, { current: number }][] =>
          bucket.current == null ? [] : [[chain, { current: bucket.current }]],
        ),
      ),
    ]),
  );
  const { chainSplitProvenanceById, rejectedAssetIds: rejectedSplitProvenanceIds } = captureChainSplitProvenance(
    peggedAssets, chainCirculatingById, stablecoinsCached.updatedAt, clockSec,
  );
  if (rejectedSplitProvenanceIds.length) {
    logWorkerEvent({ scope: "lib", level: "warn", event: "v9-capture-chain-split-provenance-rejected",
      message: "Safety Score v9 capture withheld malformed on-chain split provenance",
      metadata: { assetIds: rejectedSplitProvenanceIds } });
  }
  const input = normalizeNativeV9Input({
    schemaVersion: 4,
    captureKind: "native-v9-inputs",
    capturedAt: new Date(clockSec * 1_000).toISOString(),
    sourceGeneration: `report-cards:${SAFETY_SCORE_METHODOLOGY_VERSION}:${stablecoinsCached.updatedAt}`,
    registryRevision: `sha256:${registryFingerprint}`,
    methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
    clockSec,
    updatedAt: stablecoinsCached.updatedAt,
    liquidityStale,
    redemptionStale,
    inputFreshness: scoringInputFreshness,
    v9PublicationInputHealth: {
      ...v9PublicationInputHealth,
      dex: {
        ...v9PublicationInputHealth.dex,
        generationId: dexPublication.generationId,
        updatedAtSec: dexPublication.updatedAt,
      },
      redemption: {
        ...v9PublicationInputHealth.redemption,
        state: consumedInputUnavailable ? "unavailable" : redemptionStale ? "stale" : v9PublicationInputHealth.redemption.state,
        generationId: redemptionSnapshotProvenance.runId ?? redemptionGenerationId,
        updatedAtSec: redemptionUpdatedAt,
      },
    },
    pegDataById,
    ...(referenceAdmissionEnabled || Object.keys(pegEvidenceById).length ? { pegEvidenceById } : {}),
    ...(directMetalReferences ? { directMetalReferences } : {}),
    navPriceById: buildNavPriceById(peggedAssets, clockSec),
    exitOutputPriceById: buildExitOutputPriceById(peggedAssets, clockSec),
    activeDepegPeakBpsById: Object.fromEntries(activeDepegPeakBpsById),
    safetyScoreV9DirectionalPeg,
    redemptionBackstopMap,
    liveReserveMap: Object.fromEntries(liveReserveMap),
    liveReserveProvenanceMap: Object.fromEntries(capturedReserveProvenanceMap),
    lenderCollateralBacking,
    pipelineGapByAssetId,
    chainCirculatingById,
    ...(Object.keys(chainSplitProvenanceById).length ? { chainSplitProvenanceById } : {}),
    aggregateCirculatingById: Object.fromEntries(
      peggedAssets.map((asset) => [
        asset.id,
        { circulating: asset.circulating, observedAtSec: asset.supplyObservedAt ?? null },
      ]),
    ),
    dexDeploymentSupplyCoverageById,
    liveToFallbackCoins,
    activeAssetIds,
    dexGenerationId: dexPublication.generationId,
    redemptionGenerationId,
    dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(dexLiqMap, dexPublication.generationId),
    redemptionPayloadFingerprint: computeRedemptionPayloadFingerprint(redemptionBackstopMap, redemptionGenerationId),
    registryFingerprint,
    inputMethodologyVersions: projectReportCardsFixedInputMethodologyVersions({
      methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
      dexLiqMap: Object.fromEntries(
        ACTIVE_STABLECOINS.map((coin) => [coin.id, { methodologyVersion: [...dexMethodologyVersions][0] }]),
      ),
      pegDataById,
      redemptionBackstopMap,
    }),
    dexLiqMap,
  });

  return {
    input,
    v9PegProvenanceSource: {
      clockSec,
      eventsByCoin: pegAnalytics.eventsByCoin,
      heldDeviationBpsById: new Map([...heldDeviationById].map(([id, held]) => [id, held.deviationBps])),
    },
    completeness: { expectedCount: activeAssetIds.length },
    measuredRouteOverlay,
  };
}
