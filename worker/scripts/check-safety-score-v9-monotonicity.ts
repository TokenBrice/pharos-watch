/**
 * Standing Safety Score V9 synthetic monotonicity sweep.
 *
 * Runs offline against the full-registry V9 fixture (enriched with deterministic
 * skewed and uniform multi-chain bridge shares across every authored `bridgeRouteRisk.routes[]`
 * chain), or against a supplied production capture via `--capture <path>`:
 *   1. Whole-profile bridge expiry (`reviewedAt = "2020-01-01"` across all
 *      assets with `bridgeRouteRisk`): asserts 0 score rises, 0 preCap rises,
 *      0 monotonicity violations, and 0 new quarantines.
 *      Losing every negative incident clearance instead (#2739): asserts 0
 *      rises and 0 violations. Assets that quarantine fail closed, because
 *      their economic partition needs the cleared controls, are listed.
 *      Lapse of each kind of backing review for age alone (#2785): mechanism
 *      overlays, then archetype reviews and reserve classifications on top, and
 *      reserve compositions alone. Runs once, offline without live reserves so
 *      the reviewed compositions are in use, except that the classifications
 *      are read on bare live rows: asserts 0 rises, 0 new quarantines and 0
 *      violations.
 *   2. Whole-profile bridge retirement (`retired` tombstone across all assets
 *      with `bridgeRouteRisk`): asserts 0 score rises, 0 preCap rises,
 *      0 monotonicity violations, and 0 new quarantines.
 *   3. Per-route retirement (`reviewDisposition: "retired"` across EVERY
 *      reviewed `external-lock-mint` route of every multi-route ELM asset):
 *      asserts 0 score rises, 0 preCap rises, 0 new quarantines, and 0
 *      monotonicity violations.
 *   4. Binding active-bridge-incident lapse (`>= 10%` supply share pinned onto
 *      every active-incident bridge chain): asserts 0 rises, 0 quarantines,
 *      0 violations, and Control <= 25 under both expiry and retirement.
 *   5. Remove a single common-mode signal at fixed supply and re-add it.
 *      Duplicating or reordering the same evidence must be score-neutral.
 *   6. Expire oracle profiles and their applicability reviews independently.
 *      Neither may raise Control, even when a binding cap hides the change.
 *   7. Wrapper pillar dominance & immutable-vault perturbations: child
 *      Exit/Control/Backing evidence loss under a low-Exit parent, parent-paying
 *      Exit route degradation, and immutable-vault mint-review expiry.
 *   8. Negative self-test: verifies `detectMonotonicityViolations` catches a
 *      counterfactual removed-evidence rise and rejects mismatched `fixedInput`
 *      / missing `evaluatedSet.assets` with `CliUsageError` (exit 2).
 *   8. Extended only (`--extended`, advisory): strip live-reserve rows with a
 *      realistic fallback census and report score/preCap rises and violations.
 *   9. Extended only (`--extended`, advisory, meaningful with `--capture`):
 *      remove captured exit-execution route observations and report any
 *      score/preCap rise.
 *  10. Extended only (`--extended`, advisory): drop `ECONOMIC_PARTITION_V1`
 *      chain-supply rows and report any score/preCap rise.
 *  11. Extended only (`--extended`, advisory): on a fixture whose measured
 *      evidence is adverse (shallow DEX exits, reviewed reserve books, lender
 *      books lent entirely without collateral), lose one evidence class at a time:
 *      each asset's own DEX routes while the feed stays current, every admitted
 *      lender book past its age budget, and every authored reserve bound past
 *      its own. Rises are known and reported per pillar, before caps and as
 *      published. Require adverse evidence loss and pillar movement, except
 *      when every expired book retains its ceiling. `--only-extended` runs 8 to 11 alone.
 */
import { logWorkerEvent } from "../src/lib/structured-log";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import reserveBoundRegistry from "@shared/data/safety-score-v9/reserve-bound-facts-v1.json";
import { ACTIVE_META_BY_ID, ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import { ECONOMIC_PARTITION_V1 } from "@shared/lib/safety-score-v9/economic-partition";
import { deriveLenderBookObservationIdentity, supportsLenderBookObservation } from "@shared/lib/safety-score-v9/lender-book-registry";
import { scoreV9EvaluatedAsset, type V9ProductionScoreTrace } from "@shared/lib/safety-score-v9/score";
import { loadV9CandidateMethodologyPolicy, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { computeRedemptionPayloadFingerprint, computeReportCardsRegistryFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/evidence";
import { resolveChainId } from "@shared/types/chain-identity";
import type { BridgeRouteDeployment } from "@shared/types/stablecoin-meta-control-schemas";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { V9AssetFactsV3 } from "@shared/types/safety-score-v9-facts";
import { V9_QUALITY_PILLARS, type V9QualityPillar } from "@shared/types/safety-score-v9-quality-pillars";
import { LenderBookObservationSchema, type LenderBookObservation } from "@shared/types/safety-score-v9-lender-book";
import {
  CliUsageError,
  parseStrictCliArgs,
  runCliEntrypoint,
  writeCliHelpIfRequested,
} from "../../scripts/lib/cli-args.mjs";
import { buildSafetyScoreV9Candidate } from "../src/lib/safety-score-v9/candidate";
import { getSafetyScoreV9NegativeIncidentReviews } from "../src/lib/safety-score-v9/extension-incidents";
import { MECHANISM_REVIEW_OVERLAYS, type MechanismReviewOverlay } from "../src/lib/safety-score-v9/extension-mechanism";
import {
  computeNativeDexLiquidityPayloadFingerprint,
  normalizeNativeV9Input,
  normalizeSafetyScoreV9CompilerInput,
  type NativeDexLiquidityRow,
  type SafetyScoreV9CompilerInput,
} from "../src/lib/safety-score-v9/native-input";
import {
  parseSafetyScoreV9ReplayLaneScreening,
  replayLaneIncidentCertificates,
} from "../src/lib/safety-score-v9/publication-replay-capture";
import { parseSafetyScoreV9TransferMaterialityGeneration } from "../src/lib/safety-score-v9/transfer-materiality";
import {
  assertMatchingFixedInput,
  detectMonotonicityViolations,
  type MonotonicityViolation,
} from "./diff-safety-score-v9-replays";
import { admitSafetyScoreV9ReplayView } from "./lib/safety-score-v9-replay-validation";

const USAGE = `Usage: npm run safety-score-v9:check-monotonicity -- [options]

Options:
  --capture <path>   Optional V9 capture JSON to sweep instead of the offline full-registry fixture
  --extended         Also run the advisory extended evidence-loss perturbation sweeps
  --only-extended    Run the advisory extended sweeps without the gating ones
  --json             Emit machine-readable JSON summary
  -h, --help         Show this help`;

interface SweepOutcome {
  name: string;
  mutatedAssets: number;
  mutatedRoutes?: number;
  checkedAssets: number;
  scoreRises: string[];
  preCapRises: string[];
  inheritableRises: string[];
  newQuarantines: string[];
  /** Quarantines this evidence loss must cause: the asset loses its rating instead of rising. */
  failClosedQuarantines?: string[];
  violations: MonotonicityViolation[];
  advisory?: boolean;
  /** Evidence-loss sweeps: assets whose own baseline was adverse on the pillar that lost evidence. */
  baselineWitnesses?: number;
  vacuity?: string;
  retainedLenderCeilings?: number;
  /** Evidence-loss sweeps: assets with any pillar change, so a clean result is not an idle one. */
  movedAssets?: number;
  /** Evidence-loss sweeps: pillar rises, visible even when a cap hides them from the published score. */
  pillarRises?: Record<V9QualityPillar, string[]>;
}

type Pipeline = Awaited<ReturnType<typeof buildSafetyScoreV9Candidate>>;

function deriveSweepClockSec(): number {
  let maxSec = Math.floor(Date.parse("2026-11-25T00:00:00.000Z") / 1_000);
  const scan = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) scan(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        if ((key === "reviewedAt" || key === "compositionAsOf") && typeof entry === "string") {
          const sec = Math.floor(Date.parse(entry.length === 10 ? `${entry}T00:00:00.000Z` : entry) / 1_000);
          if (Number.isFinite(sec) && sec > maxSec) maxSec = sec;
        } else {
          scan(entry);
        }
      }
    }
  };
  scan(ACTIVE_STABLECOINS);
  return maxSec + 86_400;
}

type Distribution = "skewed" | "uniform";

function buildMultiChainFullRegistryInput(distribution: Distribution): SafetyScoreV9CompilerInput {
  const clockSec = deriveSweepClockSec();
  const dexUpdatedAtSec = clockSec - 100;
  const dexGenerationId = `dex-liquidity-${dexUpdatedAtSec}`;
  const dexLiqMap: Record<string, NativeDexLiquidityRow> = Object.fromEntries(
    ACTIVE_STABLECOINS.map((coin) => [
      coin.id,
      {
        updatedAt: dexUpdatedAtSec,
        exitRouteObservations: [
          {
            routeId: `dex:sweep:${coin.id}`,
            routeFamily: "dex-amm" as const,
            scope: {
              kind: "chain-contract" as const,
              chain: "ethereum",
              contractOrPoolId: `${coin.id}:sweep-pool`,
              protocol: "sweep-fixture",
            },
            requestedNotionalUsd: 100_000,
            settlementHorizonSec: 300,
            maxCostBps: 200,
            executableUsd: 80_000,
            completionRatio: 0.8,
            output: { kind: "fiat" as const, currency: "USD", assetKeys: ["fiat:USD"] },
            evidenceKind: "reserve-based-amm-simulation" as const,
            confidence: "high" as const,
            scoreEligible: true,
            observedAt: dexUpdatedAtSec,
            freshnessSeconds: clockSec - dexUpdatedAtSec,
            commonModeKeys: ["chain:ethereum", "protocol:sweep-fixture"],
            capacityCurve: [100_000, 1_000_000, 10_000_000, 100_000_000].map((notional) => ({
              requestedNotionalUsd: notional,
              maxCostBps: 200,
              executableUsd: notional * 0.8,
              completionRatio: 0.8,
            })),
          },
        ],
        exitRouteObservationCoverage: {
          status: "populated" as const,
          capabilityMatrixVersion: "p4a.4",
          retainedPoolCount: 1,
          observationCount: 1,
          scoreEligibleObservationCount: 1,
          scoreEligiblePoolCount: 1,
          scoreEligibleCapabilityPoolCount: 1,
          unsupportedPoolCount: 0,
          evidenceCounts: { "reserve-based-amm-simulation": 1 },
          unsupportedReasons: {},
        },
      },
    ]),
  );
  const chainCirculatingById: Record<string, Record<string, { current: number }>> = {};
  for (const coin of ACTIVE_STABLECOINS) {
    const routes = coin.bridgeRouteRisk?.routes ?? [];
    const isNativeRoute = (route: (typeof routes)[number]) =>
      route.routeClass === "native" || route.issuanceModel === "native-issuance";
    const nativeChains = [
      ...new Set(
        routes
          .filter(isNativeRoute)
          .map((route) => resolveChainId(route.destinationChain))
          .filter((chain): chain is string => chain !== null),
      ),
    ];
    const bridgedChains = [
      ...new Set(
        routes
          .filter((route) => !isNativeRoute(route))
          .map((route) => resolveChainId(route.destinationChain))
          .filter((chain): chain is string => chain !== null && !nativeChains.includes(chain)),
      ),
    ];
    const allChains = [...nativeChains, ...bridgedChains];
    if (allChains.length <= 1) {
      chainCirculatingById[coin.id] = { ethereum: { current: 10_000_000 } };
    } else if (distribution === "uniform") {
      chainCirculatingById[coin.id] = Object.fromEntries(
        allChains.map((chain) => [chain, { current: 10_000_000 / allChains.length }]),
      );
    } else if (nativeChains.length > 0 && bridgedChains.length > 0) {
      const rows: Record<string, { current: number }> = {};
      // The original skew tests sub-material tails. Uniform shares also activate
      // multiple material common-mode domains on the same bridge holdings.
      const perNative = Math.round(7_500_000 / nativeChains.length);
      for (const chain of nativeChains) rows[chain] = { current: perNative };
      const weights = bridgedChains.map((_, idx) => 2 ** Math.max(0, bridgedChains.length - 1 - idx));
      const weightSum = weights.reduce((sum, w) => sum + w, 0);
      bridgedChains.forEach((chain, idx) => {
        rows[chain] = { current: Math.max(10_000, Math.round((2_500_000 * weights[idx]!) / weightSum)) };
      });
      chainCirculatingById[coin.id] = rows;
    } else {
      const rows: Record<string, { current: number }> = {};
      const weights = allChains.map((_, idx) => 2 ** Math.max(0, allChains.length - 1 - idx));
      const weightSum = weights.reduce((sum, w) => sum + w, 0);
      allChains.forEach((chain, idx) => {
        rows[chain] = { current: Math.max(10_000, Math.round((10_000_000 * weights[idx]!) / weightSum)) };
      });
      chainCirculatingById[coin.id] = rows;
    }
  }
  const redemptionGenerationId = "redemption-backstops-unavailable";
  return normalizeNativeV9Input({
    schemaVersion: 4,
    captureKind: "native-v9-inputs",
    activeAssetIds: ACTIVE_STABLECOINS.map((coin) => coin.id),
    capturedAt: new Date(clockSec * 1_000).toISOString(),
    sourceGeneration: `report-cards:${SAFETY_SCORE_METHODOLOGY_VERSION}:${clockSec}`,
    dexGenerationId,
    dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(dexLiqMap, dexGenerationId),
    redemptionGenerationId,
    redemptionPayloadFingerprint: computeRedemptionPayloadFingerprint({}, redemptionGenerationId),
    registryRevision: "safety-score-v9-monotonicity-sweep",
    registryFingerprint: computeReportCardsRegistryFingerprint(),
    methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
    clockSec,
    updatedAt: clockSec,
    liquidityStale: false,
    redemptionStale: true,
    inputFreshness: {
      dexLiquidity: { updatedAt: dexUpdatedAtSec, ageSeconds: 100, stale: false },
      redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
    },
    inputMethodologyVersions: {
      safetyScore: SAFETY_SCORE_METHODOLOGY_VERSION,
      dexLiquidity: ["sweep-fixture"],
      pegScore: ["sweep-fixture"],
      redemptionBackstop: [],
    },
    v9PublicationInputHealth: {
      dex: { state: "current", generationId: dexGenerationId, updatedAtSec: dexUpdatedAtSec },
      redemption: { state: "unavailable", generationId: null, updatedAtSec: null },
      liveReserves: { state: "available", coverageRatio: 1 },
    },
    pegDataById: Object.fromEntries(
      ACTIVE_STABLECOINS.map((coin) => [
        coin.id,
        {
          id: coin.id,
          symbol: coin.symbol,
          name: coin.name,
          pegType: "peggedUSD",
          pegCurrency: "USD",
          governance: coin.flags.governance,
          currentDeviationBps: 1,
          pegScore: 100,
          priceSource: "sweep-fixture",
          priceObservedAt: dexUpdatedAtSec,
          pegPct: 100,
          severityScore: 100,
          spreadPenalty: 0,
          eventCount: 0,
          worstDeviationBps: null,
          activeDepeg: false,
          lastEventAt: null,
          trackingSpanDays: 365,
          historyCoverage: {
            startedAt: clockSec - 365 * 24 * 60 * 60,
            source: "asset-age" as const,
            status: "assumed" as const,
          },
          methodologyVersion: "sweep-fixture",
        },
      ]),
    ),
    activeDepegPeakBpsById: {},
    dexLiqMap,
    redemptionBackstopMap: {},
    liveReserveMap: Object.fromEntries(
      ACTIVE_STABLECOINS.map((coin) => [
        coin.id,
        [
          {
            name: "Sweep fixture reserves",
            pct: 100,
            risk: "very-low" as const,
            assetClass: "cash" as const,
            issuerOrObligor: `issuer:${coin.id}`,
            riskFactors: ["custody", "counterparty"],
            liquidityHorizon: "immediate" as const,
            maturityDaysMax: 0,
          },
        ],
      ]),
    ),
    liveReserveProvenanceMap: Object.fromEntries(
      ACTIVE_STABLECOINS.map((coin) => [
        coin.id,
        { source: "sweep-fixture", fetchedAt: dexUpdatedAtSec },
      ]),
    ),
    aggregateCirculatingById: Object.fromEntries(
      ACTIVE_STABLECOINS.map((coin) => [
        coin.id,
        { circulating: { peggedUSD: 10_000_000 }, observedAtSec: dexUpdatedAtSec },
      ]),
    ),
    chainCirculatingById,
    dexDeploymentSupplyCoverageById: {},
    liveToFallbackCoins: [],
  });
}

function loadCaptureInput(capturePath: string) {
  const raw = JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, unknown>;
  const fixedInput = normalizeSafetyScoreV9CompilerInput(raw.fixedInput ?? raw);
  const transferMaterialityGeneration = raw.transferMaterialityGeneration
    ? parseSafetyScoreV9TransferMaterialityGeneration(raw.transferMaterialityGeneration)
    : null;
  const laneScreening = raw.laneScreening
    ? parseSafetyScoreV9ReplayLaneScreening(raw.laneScreening)
    : null;
  const laneIncidentCertificates = laneScreening
    ? replayLaneIncidentCertificates(laneScreening)
    : undefined;
  const laneEmitterDescriptors = laneScreening?.descriptors;
  return {
    fixedInput,
    transferMaterialityGeneration,
    laneIncidentCertificates,
    laneEmitterDescriptors,
  };
}

function cloneMetaMap(
  mutate: (assetId: string, meta: StablecoinMeta) => StablecoinMeta | null,
  source: ReadonlyMap<string, StablecoinMeta> = ACTIVE_META_BY_ID,
): { metaById: Map<string, StablecoinMeta>; mutatedCount: number } {
  const metaById = new Map<string, StablecoinMeta>();
  let mutatedCount = 0;
  for (const [assetId, meta] of source) {
    const next = mutate(assetId, meta);
    if (next !== null) {
      metaById.set(assetId, next);
      mutatedCount += 1;
    } else {
      metaById.set(assetId, meta);
    }
  }
  return { metaById, mutatedCount };
}

function recordRises(
  outcome: SweepOutcome,
  id: string,
  before: V9ProductionScoreTrace,
  after: V9ProductionScoreTrace,
): void {
  for (const [score, rises] of [
    ["finalScore", outcome.scoreRises],
    ["preCapScore", outcome.preCapRises],
    ["inheritableScore", outcome.inheritableRises],
  ] as const) {
    const left = before[score], right = after[score];
    if (left !== null && right !== null && right > left) rises.push(`${id}:${left}->${right}`);
  }
}

function sweepCommonModeEvidence(baseline: ReturnType<typeof buildSafetyScoreV9Candidate>): SweepOutcome {
  const policy = loadV9CandidateMethodologyPolicy(baseline.fixedInput.clockSec);
  const outcome: SweepOutcome = {
    name: "deployment-common-mode", mutatedAssets: 0, checkedAssets: baseline.evaluatedSet.assets.length,
    scoreRises: [], preCapRises: [], inheritableRises: [], newQuarantines: [], violations: [],
  };
  for (const { assetId, scoreInput, trace } of baseline.evaluatedSet.assets) {
    const signals = scoreInput.dependencyStructuralSignals;
    const measured = signals.filter((signal) => signal.economicLossScope === "deployment" &&
      signal.responsibility === "measured-adverse" && signal.pricedInPillar === undefined &&
      signal.materialSharePct !== undefined && signal.severity !== "low");
    if (!measured.length || trace.finalScore === null) continue;
    outcome.mutatedAssets++;
    const replay = (dependencyStructuralSignals: typeof signals) =>
      scoreV9EvaluatedAsset({ ...scoreInput, dependencyStructuralSignals }, policy);
    const repeated = replay([...signals, ...measured].reverse());
    for (const stage of ["preCapScore", "finalScore", "inheritableScore"] as const) {
      if (repeated[stage] !== trace[stage]) throw new Error(`Duplicate common-mode evidence changed ${assetId} ${stage}`);
    }
    for (const signal of measured) {
      const without = replay(signals.filter((other) => other !== signal));
      recordRises(outcome, `${assetId}@${signal.riskEventKey}`, without, trace);
    }
  }
  return outcome;
}

function summarizeSweep(
  name: string,
  mutatedAssets: number,
  beforePipeline: Awaited<ReturnType<typeof buildSafetyScoreV9Candidate>>,
  afterPipeline: Awaited<ReturnType<typeof buildSafetyScoreV9Candidate>>,
  options: { advisory?: boolean; sameFixedInput?: boolean } = {},
): SweepOutcome {
  const beforeArtifact = admitSafetyScoreV9ReplayView({ pipeline: beforePipeline });
  // Input-mutation sweeps derive a new base-input generation id for the
  // perturbed input. The monotonicity precondition still compares the exact
  // same scoring clock/fixed-input identity; the detector itself reads only the
  // evaluated facts/traces, not the fixed-input bytes.
  const afterArtifact = admitSafetyScoreV9ReplayView({
    pipeline: options.sameFixedInput === false
      ? { ...afterPipeline, fixedInput: beforePipeline.fixedInput }
      : afterPipeline,
  });
  const { violations, checkedAssetCount } = detectMonotonicityViolations(beforeArtifact, afterArtifact);
  const beforeById = new Map(beforePipeline.evaluatedSet.assets.map((asset) => [asset.assetId, asset]));
  const outcome: SweepOutcome = {
    name, mutatedAssets, checkedAssets: checkedAssetCount,
    scoreRises: [], preCapRises: [], inheritableRises: [], newQuarantines: [], violations,
  };
  for (const afterAsset of afterPipeline.evaluatedSet.assets) {
    const beforeAsset = beforeById.get(afterAsset.assetId);
    if (beforeAsset) recordRises(outcome, afterAsset.assetId, beforeAsset.trace, afterAsset.trace);
  }
  const beforeQuarantines = new Set(beforePipeline.quarantines.map((q) => q.assetId));
  outcome.newQuarantines = afterPipeline.quarantines
    .map((q) => q.assetId)
    .filter((assetId) => !beforeQuarantines.has(assetId))
    .sort();
  return options.advisory ? { ...outcome, advisory: true } : outcome;
}

function runNegativeSelfTest(
  baselinePipeline: Awaited<ReturnType<typeof buildSafetyScoreV9Candidate>>,
): void {
  // 1. Mismatched fixedInput must throw CliUsageError (exit 2).
  let mismatchedRejected = false;
  try {
    assertMatchingFixedInput(
      { pipeline: baselinePipeline },
      {
        pipeline: {
          ...baselinePipeline,
          fixedInput: { ...baselinePipeline.fixedInput, clockSec: baselinePipeline.fixedInput.clockSec + 60 },
        },
      },
    );
  } catch (error) {
    mismatchedRejected = error instanceof CliUsageError;
  }
  if (!mismatchedRejected) {
    throw new Error("Monotonicity self-test failed: mismatched fixedInput did not throw CliUsageError");
  }

  // 2. Missing evaluatedSet.assets must throw CliUsageError (exit 2).
  let missingEvalRejected = false;
  try {
    assertMatchingFixedInput(
      { pipeline: baselinePipeline },
      { pipeline: { fixedInput: baselinePipeline.fixedInput, candidate: baselinePipeline.candidate } },
    );
  } catch (error) {
    missingEvalRejected = error instanceof CliUsageError;
  }
  if (!missingEvalRejected) {
    throw new Error("Monotonicity self-test failed: missing evaluatedSet.assets did not throw CliUsageError");
  }

  // 3. Removed-evidence score rise must be caught by detectMonotonicityViolations.
  const target = baselinePipeline.evaluatedSet.assets.find(
    (asset) =>
      asset.trace.finalScore !== null &&
      asset.scoreInput.pillars.exit.score !== null &&
      asset.scoreInput.pillars.exit.score < 50 &&
      asset.exit.routes.length > 0,
  ) ?? baselinePipeline.evaluatedSet.assets.find(
    (asset) => asset.trace.finalScore !== null && asset.exit.routes.length > 0,
  );
  if (!target) {
    throw new Error("Monotonicity self-test failed: could not locate an asset with exit routes");
  }
  const mutatedEval = baselinePipeline.evaluatedSet.assets.map((asset) => {
    if (asset.assetId !== target.assetId) return asset;
    const beforeExit = asset.scoreInput.pillars.exit.score ?? 40;
    const beforeFinal = asset.trace.finalScore ?? 50;
    return {
      ...asset,
      exit: { ...asset.exit, routes: [], primaryRouteKey: null },
      scoreInput: {
        ...asset.scoreInput,
        pillars: {
          ...asset.scoreInput.pillars,
          exit: {
            ...asset.scoreInput.pillars.exit,
            score: Math.max(50, beforeExit + 5),
            evidenceLevel: "limited" as const,
            limitedEvidenceCauses: ["U" as const],
            supportedComponentKeys: [],
          },
        },
      },
      trace: {
        ...asset.trace,
        preCapScore: (asset.trace.preCapScore ?? beforeFinal) + 3,
        finalScore: beforeFinal + 3,
      },
    };
  });
  const mutatedCards = baselinePipeline.candidate.cards.map((card) =>
    card.id === target.assetId && card.score !== null ? { ...card, score: card.score + 3 } : card,
  );
  const selfTest = detectMonotonicityViolations(
    { pipeline: baselinePipeline },
    {
      pipeline: {
        ...baselinePipeline,
        evaluatedSet: { ...baselinePipeline.evaluatedSet, assets: mutatedEval },
        candidate: { ...baselinePipeline.candidate, cards: mutatedCards },
      },
    },
  );
  if (!selfTest.violations.some((v) => v.assetId === target.assetId)) {
    throw new Error(
      `Monotonicity self-test failed: removed-evidence rise on ${target.assetId} was not detected`,
    );
  }
}

function retireBridgeRoute(
  meta: StablecoinMeta,
  targetRoute: BridgeRouteDeployment,
): StablecoinMeta {
  const routes = meta.bridgeRouteRisk?.routes ?? [];
  const nextRoutes = routes.map((route) =>
    route.id.toLowerCase() === targetRoute.id.toLowerCase()
      ? {
          id: route.id,
          destinationChain: route.destinationChain,
          contractAddress: route.contractAddress,
          protocol: route.protocol,
          ...(route.sourceChain ? { sourceChain: route.sourceChain } : {}),
          ...(route.failureDomainKeys ? { failureDomainKeys: route.failureDomainKeys } : {}),
          issuanceModel: "unknown" as const,
          routeClass: "unknown" as const,
          riskTier: "opaque-or-unknown" as const,
          semantics: "unknown" as const,
          scope: "unknown" as const,
          reviewDisposition: "retired" as const,
          retiredReason: `Synthetic per-route retirement monotonicity check for ${targetRoute.id}`,
        }
      : route,
  );
  const nextControls = (meta.bridgeRouteRisk?.controls ?? [])
    .map((control) => ({
      ...control,
      routeRefs: control.routeRefs.filter((ref) => ref.toLowerCase() !== targetRoute.id.toLowerCase()),
    }))
    .filter((control) => control.routeRefs.length > 0);
  const remainingControlIds = new Set(nextControls.map((control) => control.id.toLowerCase()));
  const nextScopedQuestions = meta.bridgeRouteRisk?.scopedQuestions?.filter((question) =>
    remainingControlIds.has(question.controlRef.toLowerCase()),
  );
  return {
    ...meta,
    bridgeRouteRisk: {
      ...meta.bridgeRouteRisk!,
      routes: nextRoutes,
      controls: nextControls.length > 0 ? nextControls : undefined,
      ...(meta.bridgeRouteRisk?.scopedQuestions
        ? { scopedQuestions: nextScopedQuestions && nextScopedQuestions.length > 0 ? nextScopedQuestions : undefined }
        : {}),
    },
  };
}

function collectDependencyClosure(
  seedIds: ReadonlySet<string>,
  compiledAssets: readonly V9AssetFactsV3[],
  includeDownstream: boolean,
): Set<string> {
  const parentsByAsset = new Map<string, Set<string>>();
  const childrenByAsset = new Map<string, Set<string>>();
  const exitOutputsByAsset = new Map<string, Set<string>>();
  const activeSet = new Set(compiledAssets.map((asset) => asset.assetId));
  for (const asset of compiledAssets) {
    const parents = parentsByAsset.get(asset.assetId) ?? new Set<string>();
    for (const edge of asset.dependencies.edges) {
      parents.add(edge.upstreamAssetId);
      const children = childrenByAsset.get(edge.upstreamAssetId) ?? new Set<string>();
      children.add(asset.assetId);
      childrenByAsset.set(edge.upstreamAssetId, children);
    }
    for (const exposure of asset.reserveExposures) {
      if (exposure.trackedAssetId !== null) {
        parents.add(exposure.trackedAssetId);
        const children = childrenByAsset.get(exposure.trackedAssetId) ?? new Set<string>();
        children.add(asset.assetId);
        childrenByAsset.set(exposure.trackedAssetId, children);
      }
    }
    const exitOutputs = new Set<string>();
    for (const route of asset.exitRoutes) {
      if (route.output.kind !== "tracked-stablecoin") continue;
      for (const outputAssetId of route.output.assetKeys) {
        if (activeSet.has(outputAssetId) && outputAssetId !== asset.assetId) {
          exitOutputs.add(outputAssetId);
        }
      }
    }
    exitOutputsByAsset.set(asset.assetId, exitOutputs);
    parentsByAsset.set(asset.assetId, parents);
  }
  const visited = new Set<string>(seedIds);
  const queue = [...seedIds];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const parent of parentsByAsset.get(current) ?? []) {
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
    if (includeDownstream) {
      for (const child of childrenByAsset.get(current) ?? []) {
        if (!visited.has(child)) {
          visited.add(child);
          queue.push(child);
        }
      }
    }
  }
  // Exit-route tracked-stablecoin outputs only read pegDataById / exitOutputPriceById
  // at 1 hop; add them after graph traversal so sliced rounds stay fast without drift.
  for (const assetId of [...visited]) {
    for (const outputAssetId of exitOutputsByAsset.get(assetId) ?? []) {
      if (!visited.has(outputAssetId)) {
        visited.add(outputAssetId);
        for (const parent of parentsByAsset.get(outputAssetId) ?? []) {
          if (!visited.has(parent)) queue.push(parent);
        }
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const parent of parentsByAsset.get(current) ?? []) {
      if (!visited.has(parent)) queue.push(parent);
    }
  }
  return visited;
}

function pickRecord<T>(
  record: Readonly<Record<string, T>> | undefined,
  subsetIds: ReadonlySet<string>,
): Record<string, T> {
  if (!record) return {};
  const out: Record<string, T> = {};
  for (const [id, value] of Object.entries(record)) {
    if (subsetIds.has(id)) out[id] = value;
  }
  return out;
}

function sliceFixedInput(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  subsetIds: ReadonlySet<string>,
): SafetyScoreV9CompilerInput {
  const activeAssetIds = fixedInput.activeAssetIds.filter((id) => subsetIds.has(id));
  const dexLiqMap = pickRecord(fixedInput.dexLiqMap, subsetIds);
  const redemptionBackstopMap = pickRecord(fixedInput.redemptionBackstopMap, subsetIds);
  const directionalPeg = fixedInput.safetyScoreV9DirectionalPeg
    ? {
        premiumWeight: fixedInput.safetyScoreV9DirectionalPeg.premiumWeight,
        pegScoreById: pickRecord(fixedInput.safetyScoreV9DirectionalPeg.pegScoreById, subsetIds),
        activeDiscountPeakBpsById: pickRecord(
          fixedInput.safetyScoreV9DirectionalPeg.activeDiscountPeakBpsById,
          subsetIds,
        ),
      }
    : undefined;
  const lenderCollateralBacking = fixedInput.lenderCollateralBacking
    ? {
        ...fixedInput.lenderCollateralBacking,
        byAssetId: pickRecord(fixedInput.lenderCollateralBacking.byAssetId, subsetIds),
      }
    : undefined;
  const { baseInputGenerationId: _oldGen, schemaVersion: _sv, captureKind: _ck, ...rest } = fixedInput;
  const sliced = normalizeNativeV9Input({
    ...rest,
    schemaVersion: 4,
    captureKind: "native-v9-inputs",
    activeAssetIds,
    dexLiqMap,
    redemptionBackstopMap,
    dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(dexLiqMap, fixedInput.dexGenerationId),
    redemptionPayloadFingerprint: computeRedemptionPayloadFingerprint(
      redemptionBackstopMap,
      fixedInput.redemptionGenerationId,
    ),
    pegDataById: pickRecord(fixedInput.pegDataById, subsetIds),
    ...(fixedInput.navPriceById ? { navPriceById: pickRecord(fixedInput.navPriceById, subsetIds) } : {}),
    ...(fixedInput.exitOutputPriceById ? { exitOutputPriceById: fixedInput.exitOutputPriceById } : {}),
    activeDepegPeakBpsById: pickRecord(fixedInput.activeDepegPeakBpsById, subsetIds),
    ...(directionalPeg ? { safetyScoreV9DirectionalPeg: directionalPeg } : {}),
    liveReserveMap: pickRecord(fixedInput.liveReserveMap, subsetIds),
    liveReserveProvenanceMap: pickRecord(fixedInput.liveReserveProvenanceMap, subsetIds),
    chainCirculatingById: pickRecord(fixedInput.chainCirculatingById, subsetIds),
    aggregateCirculatingById: pickRecord(fixedInput.aggregateCirculatingById, subsetIds),
    safetyScoreV9SupplyAttributionById: pickRecord(fixedInput.safetyScoreV9SupplyAttributionById, subsetIds),
    ...(fixedInput.safetyScoreV9DeploymentSupplyCensusById
      ? {
          safetyScoreV9DeploymentSupplyCensusById: pickRecord(
            fixedInput.safetyScoreV9DeploymentSupplyCensusById,
            subsetIds,
          ),
        }
      : {}),
    evidenceJournalById: pickRecord(fixedInput.evidenceJournalById, subsetIds),
    supplyAttributionJournalById: pickRecord(fixedInput.supplyAttributionJournalById, subsetIds),
    ...(fixedInput.pipelineGapByAssetId
      ? { pipelineGapByAssetId: pickRecord(fixedInput.pipelineGapByAssetId, subsetIds) }
      : {}),
    pegProvenanceById: pickRecord(fixedInput.pegProvenanceById, subsetIds),
    ...(fixedInput.pegEvidenceById ? { pegEvidenceById: pickRecord(fixedInput.pegEvidenceById, subsetIds) } : {}),
    ...(fixedInput.replaySupplyObservationsById
      ? { replaySupplyObservationsById: pickRecord(fixedInput.replaySupplyObservationsById, subsetIds) }
      : {}),
    ...(lenderCollateralBacking ? { lenderCollateralBacking } : {}),
    dexDeploymentSupplyCoverageById: pickRecord(fixedInput.dexDeploymentSupplyCoverageById, subsetIds),
    liveToFallbackCoins: fixedInput.liveToFallbackCoins.filter((id) => subsetIds.has(id)),
  });
  // `safetyScoreV9SupplyAttributionById` is excluded from baseInputGenerationId; rebind
  // any packet-level baseInputGenerationId so sliced rounds preserve identical admission.
  const reboundSupplyAttribution = Object.fromEntries(
    Object.entries(sliced.safetyScoreV9SupplyAttributionById).map(([id, packet]) => [
      id,
      "baseInputGenerationId" in packet
        ? { ...packet, baseInputGenerationId: sliced.baseInputGenerationId }
        : packet,
    ]),
  );
  return { ...sliced, safetyScoreV9SupplyAttributionById: reboundSupplyAttribution };
}

function buildBindingIncidentFixedInput(
  distribution: Distribution,
  incidentChainsByAssetId: ReadonlyMap<string, ReadonlySet<string>>,
  subsetIds: ReadonlySet<string>,
): SafetyScoreV9CompilerInput {
  const base = buildMultiChainFullRegistryInput(distribution);
  const nextChainCirculatingById: Record<string, Record<string, { current: number }>> = {
    ...base.chainCirculatingById,
  };
  for (const [assetId, incidentChains] of incidentChainsByAssetId) {
    const meta = ACTIVE_META_BY_ID.get(assetId);
    const routes = meta?.bridgeRouteRisk?.routes ?? [];
    const isNativeRoute = (route: (typeof routes)[number]) =>
      route.routeClass === "native" || route.issuanceModel === "native-issuance";
    const nativeChains = [
      ...new Set(
        routes
          .filter(isNativeRoute)
          .map((route) => resolveChainId(route.destinationChain))
          .filter((chain): chain is string => chain !== null && !incidentChains.has(chain)),
      ),
    ];
    const otherBridgedChains = [
      ...new Set(
        routes
          .filter((route) => !isNativeRoute(route))
          .map((route) => resolveChainId(route.destinationChain))
          .filter(
            (chain): chain is string =>
              chain !== null && !nativeChains.includes(chain) && !incidentChains.has(chain),
          ),
      ),
    ];
    const rows: Record<string, { current: number }> = {};
    const incidentList = [...incidentChains].sort();
    const incidentBudget = Math.min(8_000_000, incidentList.length * 2_000_000);
    const perIncident = Math.round(incidentBudget / incidentList.length);
    for (const chain of incidentList) rows[chain] = { current: perIncident };
    const remaining = 10_000_000 - perIncident * incidentList.length;
    if (distribution === "skewed" && nativeChains.length > 0 && otherBridgedChains.length > 0) {
      const nativeBudget = Math.round(remaining * 0.75);
      const bridgedBudget = remaining - nativeBudget;
      const perNative = Math.round(nativeBudget / nativeChains.length);
      for (const chain of nativeChains) rows[chain] = { current: perNative };
      const weights = otherBridgedChains.map((_, idx) => 2 ** Math.max(0, otherBridgedChains.length - 1 - idx));
      const weightSum = weights.reduce((sum, w) => sum + w, 0);
      otherBridgedChains.forEach((chain, idx) => {
        rows[chain] = { current: Math.max(10_000, Math.round((bridgedBudget * weights[idx]!) / weightSum)) };
      });
    } else {
      const others = [...nativeChains, ...otherBridgedChains];
      if (others.length > 0) {
        const perOther = Math.round(remaining / others.length);
        for (const chain of others) rows[chain] = { current: perOther };
      }
    }
    nextChainCirculatingById[assetId] = rows;
  }
  return sliceFixedInput(
    { ...base, chainCirculatingById: nextChainCirculatingById },
    subsetIds,
  );
}

type DexRowArgs = [
  output: { kind: "fiat"; currency: "USD"; assetKeys: string[] } | { kind: "tracked-stablecoin"; assetKeys: string[] },
  completionRatio: number,
  options?: { confidence?: "high" | "medium" | "low"; executionCostBps?: number },
];

function makeSweepDexRow(
  assetId: string,
  clockSec: number,
  ...[output, completionRatio, options = {}]: DexRowArgs
): NativeDexLiquidityRow {
  const observedAt = clockSec - 100;
  return {
    updatedAt: observedAt,
    exitRouteObservations: [
      {
        routeId: `dex:wrapper-sweep:${assetId}`,
        routeFamily: "dex-amm",
        scope: {
          kind: "chain-contract",
          chain: "ethereum",
          contractOrPoolId: `${assetId}:wrapper-sweep-pool`,
          protocol: "sweep-fixture",
        },
        requestedNotionalUsd: 100_000,
        settlementHorizonSec: 300,
        maxCostBps: 200,
        executableUsd: 100_000 * completionRatio,
        completionRatio,
        ...(options.executionCostBps === undefined ? {} : { executionCostBps: options.executionCostBps }),
        output,
        evidenceKind: "reserve-based-amm-simulation",
        confidence: options.confidence ?? "high",
        scoreEligible: true,
        observedAt,
        freshnessSeconds: clockSec - observedAt,
        commonModeKeys: ["chain:ethereum", "protocol:sweep-fixture"],
        capacityCurve: [100_000, 1_000_000, 10_000_000, 100_000_000].map((notional) => ({
          requestedNotionalUsd: notional,
          maxCostBps: 200,
          executableUsd: notional * completionRatio,
          completionRatio,
          ...(options.executionCostBps === undefined ? {} : { executionCostBps: options.executionCostBps }),
        })),
      },
    ],
    exitRouteObservationCoverage: {
      status: "populated",
      capabilityMatrixVersion: "p4a.4",
      retainedPoolCount: 1,
      observationCount: 1,
      scoreEligibleObservationCount: 1,
      scoreEligiblePoolCount: 1,
      scoreEligibleCapabilityPoolCount: 1,
      unsupportedPoolCount: 0,
      evidenceCounts: { "reserve-based-amm-simulation": 1 },
      unsupportedReasons: {},
    },
  };
}

/** A row the producer publishes when it could not list an asset's pools. */
function makeLostDexRow(updatedAt: number, unsupportedReasons: Record<string, number> = {}): NativeDexLiquidityRow {
  return {
    updatedAt,
    exitRouteObservations: [],
    exitRouteObservationCoverage: {
      status: "unknown",
      capabilityMatrixVersion: "p4a.4",
      retainedPoolCount: 0,
      observationCount: 0,
      scoreEligibleObservationCount: 0,
      scoreEligiblePoolCount: 0,
      scoreEligibleCapabilityPoolCount: 0,
      unsupportedPoolCount: 0,
      evidenceCounts: {},
      unsupportedReasons,
    },
  };
}

function rebuildInput(
  { baseInputGenerationId: _generationId, ...input }: Readonly<SafetyScoreV9CompilerInput>,
  overrides: Partial<SafetyScoreV9CompilerInput>,
): SafetyScoreV9CompilerInput {
  return normalizeSafetyScoreV9CompilerInput({
    ...input,
    ...overrides,
    ...(overrides.dexLiqMap && {
      dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(overrides.dexLiqMap, input.dexGenerationId),
    }),
  });
}

function sealLenderBook(book: LenderBookObservation): LenderBookObservation {
  return LenderBookObservationSchema.parse({ ...book, ...deriveLenderBookObservationIdentity(book) });
}

/** A complete book with everything lent in one market that has no collateral behind it. */
function makeAdverseLenderBook(assetId: string, clockSec: number): LenderBookObservation {
  const word = (digit: string) => `0x${digit.repeat(64)}`, address = (digit: string) => `0x${digit.repeat(40)}`;
  const acquiredAtSec = clockSec - 100;
  return sealLenderBook({
    schemaVersion: 1, assetId, sourceGenerationId: "sweep-fixture", contentSha256: "0".repeat(64), acquiredAtSec,
    maxAgeSec: V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook.observationMaxAgeSec,
    status: "ok", censusScope: "complete-nav-accounted-current-book",
    deployments: [{
      chain: "ethereum", vault: address("1"), kind: "metamorpho-v1.1",
      pin: { chain: "ethereum", number: 1, hash: word("1"), timestampSec: acquiredAtSec, finality: "finalized" },
      loanToken: address("2"), loanDecimals: 6, totalAssetsRaw: "1000000", totalSupplyRaw: "1000000",
      idleAssetsRaw: "0", reconciledAssetsRaw: "1000000", reconciliationResidualRaw: "0",
      codeHashes: {}, selectorsRead: [],
      markets: [{
        account: address("1"), adapter: null, morpho: address("3"), marketId: word("4"),
        loanToken: address("2"), collateralToken: address("0"), oracle: address("0"), irm: address("5"), lltvRaw: "0",
        supplySharesRaw: "1000000", positionBorrowSharesRaw: "0", positionCollateralRaw: "0",
        marketSupplyAssetsRaw: "1000000", marketSupplySharesRaw: "1000000",
        marketBorrowAssetsRaw: "900000", marketBorrowSharesRaw: "900000",
        marketLastUpdateSec: acquiredAtSec, marketFeeRaw: "0", includedAssetsRaw: "1000000",
        accruedMethod: "morpho-blue-expected-balances", collateralMode: "unsecured",
      }],
    }],
  });
}

/** Move a book and its pins back by more than its age budget; its content stays the same. */
function expireLenderBook(book: Extract<LenderBookObservation, { status: "ok" }>): LenderBookObservation {
  const back = (sec: number) => sec - book.maxAgeSec - 86_400;
  return sealLenderBook({
    ...book, acquiredAtSec: back(book.acquiredAtSec),
    deployments: book.deployments.map((deployment) => ({
      ...deployment, pin: { ...deployment.pin, timestampSec: back(deployment.pin.timestampSec) },
      markets: deployment.markets.map((market) => ({ ...market, marketLastUpdateSec: back(market.marketLastUpdateSec) })),
    })),
  });
}

/**
 * Rounds in which no asset feeds another, so losing one round's routes together
 * reads the same for each of its assets as losing that asset's routes alone.
 */
function independentRounds(assetIds: readonly string[], compiledAssets: readonly V9AssetFactsV3[]): string[][] {
  const upstreamById = new Map(assetIds.map((id) => [id, collectDependencyClosure(new Set([id]), compiledAssets, false)]));
  const rounds: string[][] = [];
  for (const id of assetIds) {
    const round = rounds.find((members) => members.every((member) =>
      !upstreamById.get(id)!.has(member) && !upstreamById.get(member)!.has(id)));
    if (round) round.push(id); else rounds.push([id]);
  }
  return rounds;
}

export function evidenceLossVacuity(outcome: Pick<SweepOutcome,
  "name" | "mutatedAssets" | "baselineWitnesses" | "movedAssets" | "retainedLenderCeilings">) {
  if (!outcome.mutatedAssets) return "no-evidence-lost";
  if (!outcome.baselineWitnesses) return "no-adverse-baseline";
  // An expired book that remains a downward-only ceiling can leave every pillar unchanged.
  const retainedAll = outcome.name === "lender-book-expiry" && outcome.retainedLenderCeilings === outcome.mutatedAssets;
  return outcome.movedAssets || retainedAll ? undefined : "no-pillar-movement";
}

/** Sweep 11: lose one evidence class at a time from adverse measured evidence. */
async function runEvidenceLossSweeps(
  captured: Readonly<SafetyScoreV9CompilerInput>,
  isCapture: boolean,
  evaluate: (input: Readonly<SafetyScoreV9CompilerInput>) => Promise<Pipeline>,
): Promise<SweepOutcome[]> {
  const { clockSec } = captured;
  const lenderIds = captured.activeAssetIds.filter((id) => supportsLenderBookObservation(ACTIVE_META_BY_ID.get(id)?.liveReservesConfig));
  const input = isCapture ? captured : rebuildInput(captured, {
    dexLiqMap: Object.fromEntries(captured.activeAssetIds.map((id) => [id, makeSweepDexRow(
      id, clockSec, { kind: "fiat", currency: "USD", assetKeys: ["fiat:USD"] }, 0.02, { confidence: "low", executionCostBps: 195 },
    )])),
    // Without live rows the reviewed books, and the authored bounds that name them, are in use.
    // A lender book speaks only through the live parent-token claim it breaks down.
    liveReserveMap: Object.fromEntries(lenderIds.map((id) => [id, ACTIVE_META_BY_ID.get(id)!.reserves!])),
    liveReserveProvenanceMap: Object.fromEntries(lenderIds.map((id) => [id,
      { source: "morpho-lender-book", fetchedAt: clockSec - 100, lenderBookObservation: makeAdverseLenderBook(id, clockSec) }])),
  });
  const baseline = await evaluate(input);
  const factsById = (pipeline: Pipeline) => new Map(pipeline.compiledFacts.assets.map((asset) => [asset.assetId, asset]));

  const measure = async (
    name: string,
    itemsHeld: (asset: V9AssetFactsV3) => number,
    isWitness: (assetId: string) => boolean,
    losses: readonly { assetIds: ReadonlySet<string>; evaluateLoss: () => Promise<Pipeline> }[],
  ): Promise<SweepOutcome> => {
    const outcome: SweepOutcome = {
      name, advisory: true, mutatedAssets: 0, mutatedRoutes: 0, baselineWitnesses: 0, movedAssets: 0, checkedAssets: 0,
      scoreRises: [], preCapRises: [], inheritableRises: [], newQuarantines: [], violations: [],
      pillarRises: { exit: [], backing: [], control: [] },
    };
    const before = factsById(baseline);
    const moved = new Set<string>();
    const inputsBefore = new Map(baseline.evaluatedSet.assets.map((asset) => [asset.assetId, asset.scoreInput.pillars]));
    for (const { assetIds, evaluateLoss } of losses) {
      const pipeline = await evaluateLoss();
      const after = factsById(pipeline);
      const lost = [...assetIds].filter((id) => {
        const left = before.get(id), right = after.get(id);
        if (!left || !right || itemsHeld(right) >= itemsHeld(left)) return false;
        outcome.mutatedRoutes! += itemsHeld(left) - itemsHeld(right);
        return true;
      });
      if (name === "lender-book-expiry") {
        outcome.retainedLenderCeilings = lost.filter(id => after.get(id)?.lenderBook?.ceilingOnly).length;
      }
      outcome.mutatedAssets += lost.length;
      outcome.baselineWitnesses! += lost.filter(isWitness).length;
      const round = summarizeSweep(name, lost.length, baseline, pipeline, { sameFixedInput: false });
      const tag = (entry: string) => assetIds.has(entry.split(":")[0]!) ? entry : `${entry}@downstream`;
      outcome.checkedAssets = round.checkedAssets;
      outcome.scoreRises.push(...round.scoreRises.map(tag));
      outcome.preCapRises.push(...round.preCapRises.map(tag));
      outcome.inheritableRises.push(...round.inheritableRises.map(tag));
      outcome.newQuarantines.push(...round.newQuarantines);
      outcome.violations.push(...round.violations);
      for (const { assetId, scoreInput } of pipeline.evaluatedSet.assets) {
        for (const pillar of V9_QUALITY_PILLARS) {
          const left = inputsBefore.get(assetId)?.[pillar].score ?? null, right = scoreInput.pillars[pillar].score;
          if (left !== right) moved.add(assetId);
          if (left !== null && right !== null && right > left) outcome.pillarRises![pillar].push(tag(`${assetId}:${left}->${right}`));
        }
      }
    }
    outcome.movedAssets = moved.size;
    outcome.vacuity = evidenceLossVacuity(outcome);
    return outcome;
  };

  const dexRoutes = (asset: V9AssetFactsV3) => asset.exitRoutes.filter((route) => route.routeFamily === "dex-amm" || route.routeFamily === "dex-orderbook").length;
  const wasAdverse = (pillar: V9QualityPillar) => {
    const scores = new Map(baseline.evaluatedSet.assets.map((asset) => [asset.assetId, asset.scoreInput.pillars[pillar].score]));
    return (id: string) => (scores.get(id) ?? 100) < 50;
  };
  const routed = baseline.compiledFacts.assets.filter((asset) => dexRoutes(asset) > 0).map((asset) => asset.assetId);
  const dexLoss = await measure("dex-route-loss-per-asset", dexRoutes, wasAdverse("exit"),
    independentRounds(routed, baseline.compiledFacts.assets).map((round) => ({
      assetIds: new Set(round),
      evaluateLoss: () => evaluate(rebuildInput(input, { dexLiqMap: {
        ...input.dexLiqMap,
        ...Object.fromEntries(round.map((id) => [id, makeLostDexRow(input.dexLiqMap[id]!.updatedAt!, { deploymentCensusUnavailable: 1 })])),
      } })),
    })));

  const admittedBook = (asset: V9AssetFactsV3) => Number(asset.lenderBook?.observation?.status === "ok" &&
    (asset.lenderBook.status.observationState === "known" || asset.lenderBook.status.observationState === "bounded-unknown"));
  const provenance = Object.fromEntries(Object.entries(input.liveReserveProvenanceMap).map(([id, row]) => [id,
    row.lenderBookObservation?.status === "ok" ? { ...row, lenderBookObservation: expireLenderBook(row.lenderBookObservation) } : row]));
  const allIds = new Set(input.activeAssetIds);
  const bookExpiry = await measure("lender-book-expiry", admittedBook, wasAdverse("backing"),
    [{ assetIds: allIds, evaluateLoss: () => evaluate(rebuildInput(input, { liveReserveProvenanceMap: provenance })) }]);

  const knownBounds = (asset: V9AssetFactsV3) =>
    (asset.reserveBoundFacts ?? []).filter((fact) => fact.status.observationState === "known").length;
  const boundExpiry = await measure("reserve-bound-expiry", knownBounds, wasAdverse("backing"), [{
    assetIds: allIds,
    evaluateLoss: async () => {
      // Authored bounds have no input seam. Date them back in the loaded registry, then restore it.
      const authored = structuredClone(reserveBoundRegistry.assets);
      const dateBack = (node: unknown, asOfSec: number): void => {
        if (node === null || typeof node !== "object") return;
        for (const [key, value] of Object.entries(node)) {
          // A fact repeats its snapshot time in its scope, amounts and coverage.
          if (value === asOfSec) (node as Record<string, unknown>)[key] = asOfSec - 3 * 366 * 86_400;
          else dateBack(value, asOfSec);
        }
      };
      for (const facts of Object.values(reserveBoundRegistry.assets)) for (const fact of facts) dateBack(fact, fact.asOfSec);
      try {
        return await evaluate(input);
      } finally {
        Object.assign(reserveBoundRegistry.assets, authored);
      }
    },
  }]);
  return [dexLoss, bookExpiry, boundExpiry];
}

async function main(): Promise<void> {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      capture: { type: "string" },
      extended: { type: "boolean" },
      "only-extended": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;

  const sweeps: SweepOutcome[] = [];
  const capture = typeof values.capture === "string" ? loadCaptureInput(values.capture) : null;
  const mode = values["only-extended"] === true ? "extended-only" : values.extended === true ? "all" : "gating";
  const distributions: Distribution[] = capture ? ["skewed"] : ["skewed", "uniform"];
  for (const distribution of distributions) {
    const input = capture ?? {
      fixedInput: buildMultiChainFullRegistryInput(distribution),
      transferMaterialityGeneration: null,
      laneIncidentCertificates: undefined,
      laneEmitterDescriptors: undefined,
    };
    for (const sweep of await runSweeps(input, distribution, mode, capture !== null)) {
      sweeps.push({ ...sweep, name: capture ? sweep.name : `${distribution}/${sweep.name}` });
    }
  }
  const clockSec = capture?.fixedInput.clockSec ?? deriveSweepClockSec();
  const failures = sweeps.filter(
    (s) => s.vacuity || !s.advisory && (s.scoreRises.length > 0 || s.preCapRises.length > 0 || s.inheritableRises.length > 0 || s.newQuarantines.length > 0 || s.violations.length > 0),
  );
  if (values.json === true) {
    process.stdout.write(`${JSON.stringify({ clockSec, sweeps, negativeSelfTest: "passed" }, null, 2)}\n`);
  } else {
    for (const s of sweeps) {
      const routeDetail = s.mutatedRoutes === undefined ? "" : ` routes=${s.mutatedRoutes}`;
      process.stdout.write(
        `${s.name}: mutated=${s.mutatedAssets}${routeDetail} checked=${s.checkedAssets} scoreRises=${s.scoreRises.length} preCapRises=${s.preCapRises.length} inheritableRises=${s.inheritableRises.length} newQuarantines=${s.newQuarantines.length} violations=${s.violations.length}${s.baselineWitnesses === undefined ? "" : ` baselineWitnesses=${s.baselineWitnesses} moved=${s.movedAssets}`}${s.advisory ? " advisory" : ""}\n`,
      );
      if (s.vacuity) process.stdout.write(`  vacuous: ${s.vacuity}\n`);
      if (s.retainedLenderCeilings !== undefined) {
        process.stdout.write(`  expired lender books retained as downward-only ceilings: ${s.retainedLenderCeilings}/${s.mutatedAssets}\n`);
      }
      for (const pillar of s.pillarRises ? V9_QUALITY_PILLARS : []) {
        const rises = s.pillarRises![pillar];
        process.stdout.write(`  ${pillar}Rises=${rises.length}${rises.length > 0 ? `: ${rises.slice(0, 15).join(", ")}` : ""}\n`);
      }
      if (s.scoreRises.length > 0) process.stderr.write(`  scoreRises: ${s.scoreRises.slice(0, 15).join(", ")}\n`);
      if (s.preCapRises.length > 0) process.stderr.write(`  preCapRises: ${s.preCapRises.slice(0, 15).join(", ")}\n`);
      if (s.inheritableRises.length > 0) process.stderr.write(`  inheritableRises: ${s.inheritableRises.slice(0, 15).join(", ")}\n`);
      if (s.newQuarantines.length > 0) process.stderr.write(`  newQuarantines: ${s.newQuarantines.join(", ")}\n`);
      if (s.failClosedQuarantines?.length) process.stdout.write(`  failClosedQuarantines: ${s.failClosedQuarantines.join(", ")}\n`);
      for (const v of s.violations.slice(0, 15)) {
        process.stderr.write(`  violation ${v.assetId}: ${v.scoreBefore}->${v.scoreAfter} [${v.witnesses.map((w) => w.code).join(",")}]\n`);
      }
    }
    process.stdout.write("negative-self-test: passed (caught removed-evidence rise, mismatched fixedInput, missing evaluatedSet)\n");
  }
  if (failures.length > 0) {
    throw new Error(
      `V9 monotonicity sweep failed in ${failures.map((f) => f.vacuity ? `${f.name} (${f.vacuity})` : f.name).join(", ")}`,
    );
  }
}

async function runSweeps(
  captureInput: ReturnType<typeof loadCaptureInput>,
  distribution: Distribution,
  mode: "gating" | "all" | "extended-only",
  isCapture: boolean,
): Promise<SweepOutcome[]> {
  const runCandidateOnInput = async (
    fixedInput: Readonly<SafetyScoreV9CompilerInput>,
    metaById?: Map<string, StablecoinMeta>,
    useCaptureEnrichment = true,
    reviews: Omit<NonNullable<Parameters<typeof buildSafetyScoreV9Candidate>[0]["registry"]>, "metaById"> = {},
  ) => {
    const transferMaterialityGeneration = !useCaptureEnrichment
      ? null
      : captureInput.transferMaterialityGeneration === null
        ? null
        : fixedInput.baseInputGenerationId === captureInput.fixedInput.baseInputGenerationId
          ? captureInput.transferMaterialityGeneration
          : {
              ...captureInput.transferMaterialityGeneration,
              sourceBaseInputGenerationId: fixedInput.baseInputGenerationId,
            };
    return buildSafetyScoreV9Candidate({
      logQuarantine: logWorkerEvent,
      fixedInput,
      publishedAtSec: fixedInput.clockSec,
      allowRegistryMismatch: true,
      transferMaterialityGeneration,
      laneIncidentCertificates: useCaptureEnrichment ? captureInput.laneIncidentCertificates : undefined,
      laneEmitterDescriptors: useCaptureEnrichment ? captureInput.laneEmitterDescriptors : undefined,
      registry: { ...reviews, ...(metaById ? { metaById } : {}) },
    });
  };
  const runCandidate = (metaById?: Map<string, StablecoinMeta>, reviews?: Parameters<typeof runCandidateOnInput>[3]) =>
    runCandidateOnInput(captureInput.fixedInput, metaById, true, reviews);

  const baseline = await runCandidate();
  runNegativeSelfTest(baseline);

  const sweeps: SweepOutcome[] = [];
  if (mode === "extended-only") {
    await runExtendedSweeps();
    return sweeps;
  }
  sweeps.push(sweepCommonModeEvidence(baseline));

  // Sweep 1: Whole-profile bridge review expiry across all assets with bridgeRouteRisk
  const expired = cloneMetaMap((_id, meta) =>
    meta.bridgeRouteRisk
      ? { ...meta, bridgeRouteRisk: { ...meta.bridgeRouteRisk, reviewedAt: "2020-01-01" } }
      : null,
  );
  sweeps.push(
    summarizeSweep(
      "whole-profile-bridge-expiry",
      expired.mutatedCount,
      baseline,
      await runCandidate(expired.metaById),
    ),
  );

  // Sweep 1b: loss of every negative incident clearance, with all other bridge evidence unchanged.
  const { clockSec: sweepClockSec, activeAssetIds } = captureInput.fixedInput;
  const withoutClearance = await runCandidate(undefined, {
    readNegativeIncidentReviews: () => ({ reviews: [], unreadableProviders: new Map() }),
  });
  const clearanceLoss = summarizeSweep(
    "incident-clearance-loss",
    activeAssetIds.filter((id) => getSafetyScoreV9NegativeIncidentReviews(id, sweepClockSec).reviews.length > 0).length,
    baseline,
    withoutClearance,
  );
  if (!clearanceLoss.mutatedAssets) clearanceLoss.vacuity = "no-current-clearance";
  const partitionQuarantines = new Set(withoutClearance.quarantines
    .filter((row) => row.message.includes("economic-partition-missing")).map((row) => row.assetId));
  clearanceLoss.failClosedQuarantines = clearanceLoss.newQuarantines.filter((id) => partitionQuarantines.has(id));
  clearanceLoss.newQuarantines = clearanceLoss.newQuarantines.filter((id) => !partitionQuarantines.has(id));
  sweeps.push(clearanceLoss);

  // Sweep 1c: each kind of backing review lapses for age alone (#2785).
  if (distribution === "skewed") {
    const { baseInputGenerationId: _generationId, ...capturedInput } = captureInput.fixedInput;
    const enriched = captureInput.transferMaterialityGeneration !== null;
    const input = enriched ? captureInput.fixedInput
      : normalizeSafetyScoreV9CompilerInput({ ...capturedInput, liveReserveMap: {}, liveReserveProvenanceMap: {} });
    const daysAgo = (days: number) => new Date((sweepClockSec - days * 86_400) * 1_000).toISOString().slice(0, 10);
    const dateComposition = (meta: StablecoinMeta, age: number): StablecoinMeta | null => {
      const review = meta.reserveReview, report = meta.proofOfReserves?.latestReport;
      if (!review?.compositionAsOf || daysAgo(age) >= review.compositionAsOf) return null;
      return {
        ...meta,
        reserveReview: { ...review, compositionAsOf: daysAgo(age), reviewedAt: daysAgo(age - 1) },
        ...(report?.periodEnd === review.compositionAsOf ? { proofOfReserves: { ...meta.proofOfReserves!, latestReport: {
          ...report, periodEnd: daysAgo(age), publishedAt: daysAgo(age - 1),
        } } } : {}),
      };
    };
    // Reviews lapse in the order of their dates, so each lapse below is dated after the ones it is read beside.
    // A composition that reached an age budget in the three days before the clock is dated before those days.
    const { evidenceExpiry } = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence;
    const compositionBudgetsSec = [evidenceExpiry.reviewedReserveCompositionMaxAgeSec + evidenceExpiry.reviewedReserveCompositionGraceSec,
      evidenceExpiry.namedFirmReserveReportMaxAgeSec, evidenceExpiry.regulatorPeriodicFilingCompositionMaxAgeSec];
    const inOrder = cloneMetaMap((_id, meta) => {
      const ageSec = sweepClockSec - Date.parse(meta.reserveReview?.compositionAsOf ?? "") / 1_000;
      return compositionBudgetsSec.some((maxAgeSec) => ageSec > maxAgeSec && ageSec <= maxAgeSec + 3 * 86_400)
        ? dateComposition(meta, Math.ceil(ageSec / 86_400) + 3) : null;
    }).metaById;
    const mechanismOverlays = { get(assetId: string): MechanismReviewOverlay | undefined {
      const overlay = MECHANISM_REVIEW_OVERLAYS.get(assetId);
      return overlay && { ...overlay, reviewedAt: daysAgo(367), components: Object.fromEntries(
        Object.entries(overlay.components).map(([key, component]) => [key, component.review
          ? { ...component, review: { ...component.review, reviewedAt: daysAgo(367) } } : component]),
      ) as MechanismReviewOverlay["components"] };
    } };
    const lapse = async (
      name: string, before: Awaited<ReturnType<typeof runCandidate>>,
      { metaById, mutatedCount }: ReturnType<typeof cloneMetaMap>, reviews?: Parameters<typeof runCandidateOnInput>[3],
    ) => {
      const after = await runCandidateOnInput(input, metaById, true, reviews);
      const result = summarizeSweep(name, mutatedCount, before, after);
      if (!mutatedCount) result.vacuity = "no-review-to-lapse";
      sweeps.push(result);
      return after;
    };
    const inDate = await runCandidateOnInput(input, inOrder);
    const reviewedBooks = new Set(inDate.compiledFacts.assets
      .filter((asset) => asset.reserveExposures.length > 0 && !input.liveReserveMap[asset.assetId]?.length)
      .map((asset) => asset.assetId));
    // Stay inside the separate age budget of the assurance report itself.
    await lapse("reserve-composition-lapse", inDate, cloneMetaMap((assetId, meta) => reviewedBooks.has(assetId)
      ? dateComposition(meta, meta.proofOfReserves?.latestReport?.periodEnd === meta.reserveReview?.compositionAsOf ? 45 : 140) : null, inOrder));
    // The other three lapse on top of one another: a review that lapses beside
    // an already lapsed one must not raise the coin either.
    const mechanismLapsed = await lapse("mechanism-review-lapse", inDate,
      cloneMetaMap((assetId, meta) => MECHANISM_REVIEW_OVERLAYS.get(assetId) ? meta : null, inOrder), { mechanismOverlays });
    const archetypeLapse = cloneMetaMap((_id, meta) => meta.mechanismArchetypeReview
      ? { ...meta, mechanismArchetypeReview: { ...meta.mechanismArchetypeReview, reviewedAt: daysAgo(366) } } : null, inOrder);
    await lapse("archetype-review-lapse", mechanismLapsed, archetypeLapse, { mechanismOverlays });
    // A reserve classification applies to live rows only, so offline each reviewed book is served as bare live rows.
    // An enriched capture keeps its own: its supply attribution is bound to the captured input.
    const bareRows = Object.fromEntries([...ACTIVE_META_BY_ID].flatMap(([assetId, { reserves, reserveReview }]) => reserves?.length && reserveReview
      ? [[assetId, reserves.map(({ name, pct, risk, sourceKey }) => ({ name, pct, risk, ...(sourceKey && { sourceKey }) }))]] : []));
    const liveInput = enriched ? input : normalizeSafetyScoreV9CompilerInput({
      ...capturedInput,
      liveReserveMap: bareRows,
      liveReserveProvenanceMap: Object.fromEntries(Object.keys(bareRows)
        .map((assetId) => [assetId, { source: "sweep-fixture", fetchedAt: sweepClockSec - 3_600 }])),
    });
    const classified = await runCandidateOnInput(liveInput, archetypeLapse.metaById, true, { mechanismOverlays });
    const unclassified = await runCandidateOnInput(liveInput, cloneMetaMap((_id, meta) => meta.reserveReview
      ? { ...meta, reserveReview: { ...meta.reserveReview, reviewedAt: daysAgo(366) } } : null, archetypeLapse.metaById).metaById, true, { mechanismOverlays });
    const classifiedRows = (pipeline: typeof classified) => new Map(pipeline.compiledFacts.assets
      .map((asset) => [asset.assetId, asset.reserveExposures.filter((row) => row.assetClass !== null).length]));
    const rowsAfter = classifiedRows(unclassified);
    const lost = [...classifiedRows(classified)].filter(([assetId, rows]) => (rowsAfter.get(assetId) ?? rows) < rows).length;
    const result = summarizeSweep("reserve-classification-lapse", lost, classified, unclassified);
    if (!lost) result.vacuity = "no-classification-lost";
    sweeps.push(result);
  }

  // Sweep 2: Whole-profile bridge retirement tombstone across all assets with bridgeRouteRisk
  const retiredDate = new Date(captureInput.fixedInput.clockSec * 1_000).toISOString().slice(0, 10);
  const retiredWhole = cloneMetaMap((_id, meta) =>
    meta.bridgeRouteRisk
      ? {
          ...meta,
          bridgeRouteRisk: {
            ...meta.bridgeRouteRisk,
            retired: {
              reviewedAt: retiredDate >= meta.bridgeRouteRisk.reviewedAt ? retiredDate : meta.bridgeRouteRisk.reviewedAt,
              reviewer: "v9-monotonicity-sweep",
              reason: "Synthetic whole-profile bridge retirement verification",
            },
          },
        }
      : null,
  );
  sweeps.push(
    summarizeSweep(
      "whole-profile-bridge-retirement",
      retiredWhole.mutatedCount,
      baseline,
      await runCandidate(retiredWhole.metaById),
    ),
  );

  // Sweep 3: Per-route retirement of EVERY reviewed external-lock-mint route across all multi-route ELM assets
  const elmRoutesByAssetId = new Map<string, BridgeRouteDeployment[]>();
  let maxElmRoutes = 0;
  let totalElmRoutes = 0;
  for (const [assetId, meta] of ACTIVE_META_BY_ID) {
    const routes = meta.bridgeRouteRisk?.routes;
    if (!meta.bridgeRouteRisk || !routes || routes.length < 2) continue;
    const elmRoutes = routes.filter(
      (route) =>
        route.reviewDisposition === "reviewed" &&
        route.riskTier === "external-lock-mint" &&
        route.routeClass !== "native" &&
        route.issuanceModel !== "native-issuance",
    );
    if (elmRoutes.length === 0) continue;
    elmRoutesByAssetId.set(assetId, elmRoutes);
    totalElmRoutes += elmRoutes.length;
    if (elmRoutes.length > maxElmRoutes) maxElmRoutes = elmRoutes.length;
  }
  const baselinePreCapById = new Map(
    baseline.evaluatedSet.assets.map((asset) => [asset.assetId, asset.trace.preCapScore]),
  );
  const marketLeaderId = [...baseline.compiledFacts.assets]
    .filter((asset) => asset.supply.status.observationState === "known" && asset.supply.circulatingUsd !== null)
    .sort((left, right) => (right.supply.circulatingUsd ?? 0) - (left.supply.circulatingUsd ?? 0) || left.assetId.localeCompare(right.assetId))[0]?.assetId;
  const perRouteAggregate: SweepOutcome = {
    name: "per-route-elm-retirement",
    mutatedAssets: elmRoutesByAssetId.size,
    mutatedRoutes: totalElmRoutes,
    checkedAssets: baseline.evaluatedSet.assets.length,
    scoreRises: [],
    preCapRises: [],
    inheritableRises: [],
    newQuarantines: [],
    violations: [],
  };
  // Consecutive rounds often exercise different routes on the same cohort.
  // Reuse only the unchanged baseline for that exact fixed-input generation.
  let slicedBaseline: typeof baseline | undefined;
  for (let routeIndex = 0; routeIndex < maxElmRoutes; routeIndex += 1) {
    const retiredByAssetId = new Map<string, string>();
    const roundMutated = cloneMetaMap((assetId, meta) => {
      const targetRoute = elmRoutesByAssetId.get(assetId)?.[routeIndex];
      if (!targetRoute) return null;
      retiredByAssetId.set(assetId, targetRoute.id);
      return retireBridgeRoute(meta, targetRoute);
    });
    if (roundMutated.mutatedCount === 0) continue;
    let roundOutcome: SweepOutcome;
    if (routeIndex === 0) {
      // Round 0 runs across the full active registry to verify downstream DAG propagation too.
      roundOutcome = summarizeSweep(
        `per-route-elm-retirement[0]`,
        roundMutated.mutatedCount,
        baseline,
        await runCandidate(roundMutated.metaById),
      );
    } else {
      // Rounds 1..max-1 slice to the round's mutated assets plus their transitive upstream
      // dependency closure so every single ELM route is checked in seconds with zero distortion.
      const seedIds = new Set(retiredByAssetId.keys());
      if (marketLeaderId) seedIds.add(marketLeaderId);
      const closure = collectDependencyClosure(
        seedIds,
        baseline.compiledFacts.assets,
        false,
      );
      const roundInput = sliceFixedInput(captureInput.fixedInput, closure);
      if (slicedBaseline?.fixedInput.baseInputGenerationId !== roundInput.baseInputGenerationId) {
        slicedBaseline = await runCandidateOnInput(roundInput, undefined, true);
      }
      const roundBaseline = slicedBaseline;
      for (const assetId of retiredByAssetId.keys()) {
        const fullPreCap = baselinePreCapById.get(assetId);
        const slicedPreCap = roundBaseline.evaluatedSet.assets.find((a) => a.assetId === assetId)?.trace.preCapScore;
        if (
          fullPreCap !== undefined &&
          slicedPreCap !== undefined &&
          fullPreCap !== null &&
          slicedPreCap !== null &&
          Math.abs(fullPreCap - slicedPreCap) > 1e-6
        ) {
          throw new Error(
            `Sliced baseline drift on ${assetId} in per-route round ${routeIndex}: full=${fullPreCap} sliced=${slicedPreCap}`,
          );
        }
      }
      const roundAfter = await runCandidateOnInput(roundInput, roundMutated.metaById, true);
      roundOutcome = summarizeSweep(
        `per-route-elm-retirement[${routeIndex}]`,
        roundMutated.mutatedCount,
        roundBaseline,
        roundAfter,
      );
    }
    const tag = (entry: string) => {
      const assetId = entry.split(":")[0]!;
      const routeId = retiredByAssetId.get(assetId);
      return routeId ? `${entry}@${routeId}` : entry;
    };
    perRouteAggregate.scoreRises.push(...roundOutcome.scoreRises.map(tag));
    perRouteAggregate.preCapRises.push(...roundOutcome.preCapRises.map(tag));
    perRouteAggregate.inheritableRises.push(...roundOutcome.inheritableRises.map(tag));
    perRouteAggregate.newQuarantines.push(...roundOutcome.newQuarantines);
    perRouteAggregate.violations.push(...roundOutcome.violations);
  }
  perRouteAggregate.newQuarantines = [...new Set(perRouteAggregate.newQuarantines)].sort();
  sweeps.push(perRouteAggregate);

  // Sweep 4: Deterministic binding (>=10% share) active-bridge-incident lapse/retirement pass.
  // Pins >=10% supply onto every active-incident bridge chain so a binding active bridge
  // compromise cannot silently lose its binding (Control 25 -> 45) under expiry or retirement.
  const incidentChainsByAssetId = new Map<string, Set<string>>();
  for (const asset of baseline.compiledFacts.assets) {
    for (const control of asset.controls) {
      if (control.controlKind !== "bridge" || control.incidentState !== "active") continue;
      const chain = resolveChainId(control.deploymentKey.split(":")[0] ?? "");
      if (chain === null) continue;
      const chains = incidentChainsByAssetId.get(asset.assetId) ?? new Set<string>();
      chains.add(chain);
      incidentChainsByAssetId.set(asset.assetId, chains);
    }
  }
  if (incidentChainsByAssetId.size === 0) {
    throw new Error(
      "Binding active-bridge-incident monotonicity sweep requires at least one active bridge control incident in the catalog",
    );
  }
  const incidentClosure = collectDependencyClosure(
    new Set(incidentChainsByAssetId.keys()),
    baseline.compiledFacts.assets,
    true,
  );
  const bindingIncidentInput = buildBindingIncidentFixedInput(distribution, incidentChainsByAssetId, incidentClosure);
  const incidentBaseline = await runCandidateOnInput(bindingIncidentInput, undefined, false);
  const materialShareThreshold = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.deploymentMaterialSharePct / 100;
  const compromisedQuality = V9_CANDIDATE_POLICY_V1.policy.semantic.control.authorityLadder.compromised;
  for (const assetId of incidentChainsByAssetId.keys()) {
    const compiled = incidentBaseline.compiledFacts.assets.find((asset) => asset.assetId === assetId);
    const hasBindingShare = compiled?.controls.some(
      (control) =>
        control.controlKind === "bridge" &&
        control.incidentState === "active" &&
        control.materialSupplyShare !== null &&
        control.materialSupplyShare >= materialShareThreshold,
    );
    if (!hasBindingShare) {
      throw new Error(
        `Binding active-bridge-incident fixture failed to place ${assetId} at >= ${materialShareThreshold * 100}% active-incident bridge share`,
      );
    }
  }
  const incidentExpired = await runCandidateOnInput(bindingIncidentInput, expired.metaById, false);
  const incidentRetired = await runCandidateOnInput(bindingIncidentInput, retiredWhole.metaById, false);
  const bindingExpirySweep = summarizeSweep(
    "binding-active-bridge-incident-expiry",
    incidentChainsByAssetId.size,
    incidentBaseline,
    incidentExpired,
  );
  const bindingRetiredSweep = summarizeSweep(
    "binding-active-bridge-incident-retirement",
    incidentChainsByAssetId.size,
    incidentBaseline,
    incidentRetired,
  );
  for (const [label, candidatePipeline] of [
    ["binding-active-bridge-incident-expiry", incidentExpired],
    ["binding-active-bridge-incident-retirement", incidentRetired],
  ] as const) {
    for (const assetId of incidentChainsByAssetId.keys()) {
      const evaluated = candidatePipeline.evaluatedSet.assets.find((asset) => asset.assetId === assetId);
      const controlScore = evaluated?.scoreInput.pillars.control.score ?? null;
      if (controlScore === null || controlScore > compromisedQuality) {
        throw new Error(
          `${label}: ${assetId} Control score rose above compromised floor (${compromisedQuality}) to ${String(controlScore)}`,
        );
      }
    }
  }
  sweeps.push(bindingExpirySweep, bindingRetiredSweep);

  // Pair adjacent review dates across the inclusive UTC cutoff. Backdating
  // one review by years can erase all historical overlap between the profile
  // and its paths, leaving no prior effective tier to test.
  const day = 86_400;
  const cutoff = captureInput.fixedInput.clockSec - V9_REVIEW_EVIDENCE_MAX_AGE_SEC;
  const firstCurrentDay = Math.ceil(cutoff / day);
  const reviewDate = (expired: boolean) =>
    new Date((firstCurrentDay - Number(expired)) * day * 1000).toISOString().slice(0, 10);
  const oracleCohort = (scope?: "profile" | "applicability") => cloneMetaMap((_id, meta) => {
    const profile = meta.oracleRisk;
    if (!profile?.reviewedAt) return null;
    const reviewedAt = reviewDate(scope === "applicability");
    const paths = profile.paths?.map(path => path.applicability
      ? { ...path, applicability: { ...path.applicability, reviewedAt } }
      : path);
    return { ...meta, oracleRisk: {
      ...profile, reviewedAt: reviewDate(scope === "profile"),
      ...(paths ? { paths } : {}),
      ...(profile.branchApplicability ? { branchApplicability: { ...profile.branchApplicability, reviewedAt } } : {}),
    } };
  });
  const current = oracleCohort();
  const oracleBaseline = await runCandidate(current.metaById);
  const controlBefore = new Map(oracleBaseline.evaluatedSet.assets.map(a => [a.assetId, a.scoreInput.pillars.control.score]));
  for (const scope of ["profile", "applicability"] as const) {
    const lapse = oracleCohort(scope);
    const count = scope === "profile" ? current.mutatedCount : [...current.metaById.values()].filter(({ oracleRisk }) =>
      oracleRisk?.reviewedAt && (oracleRisk.branchApplicability || oracleRisk.paths?.some(path => path.applicability)),
    ).length;
    const name = `oracle-${scope}-expiry`;
    const candidate = await runCandidate(lapse.metaById);
    const result = summarizeSweep(name, count, oracleBaseline, candidate);
    if (!count) result.vacuity = "no-reviewed-profiles";
    for (const asset of candidate.evaluatedSet.assets) {
      const prior = controlBefore.get(asset.assetId);
      const next = asset.scoreInput.pillars.control.score;
      if (prior != null && next != null && next > prior) result.scoreRises.push(`${asset.assetId}:Control ${prior}->${next}`);
    }
    sweeps.push(result);
  }

  // Sweep 7: Focused wrapper monotonicity perturbations (child Exit/Control/Backing
  // evidence loss under a low-Exit parent, parent-paying Exit route degradation,
  // and immutable-vault mint-review expiry).
  const wrapperPair = captureInput.fixedInput.activeAssetIds.includes("bold-liquity") &&
    captureInput.fixedInput.activeAssetIds.includes("ybold-yearn")
    ? { parentId: "bold-liquity", childId: "ybold-yearn" }
    : null;
  if (wrapperPair !== null) {
    const pairSlice = sliceFixedInput(
      captureInput.fixedInput,
      new Set([wrapperPair.parentId, wrapperPair.childId]),
    );
    const pairClockSec = pairSlice.clockSec;
    const makePairDexRow = (assetId: string, ...rest: DexRowArgs) => makeSweepDexRow(assetId, pairClockSec, ...rest);
    const makeEmptyDexRow = () => makeLostDexRow(pairClockSec - 100);
    const rebuildPairInput = (
      dexLiqMap: Record<string, NativeDexLiquidityRow>,
      overrides: Partial<SafetyScoreV9CompilerInput> = {},
    ): SafetyScoreV9CompilerInput => {
      const { baseInputGenerationId: _oldGen, schemaVersion: _sv, captureKind: _ck, ...rest } = pairSlice;
      return normalizeNativeV9Input({
        ...rest,
        ...overrides,
        schemaVersion: 4,
        captureKind: "native-v9-inputs",
        dexLiqMap,
        dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(dexLiqMap, pairSlice.dexGenerationId),
      });
    };

    // 7a. Parent-paying Exit route under a low-Exit (< U50) parent, followed by child
    // Exit/Control/Backing evidence loss.
    const lowParentExitInput = rebuildPairInput({
      [wrapperPair.parentId]: makePairDexRow(
        wrapperPair.parentId,
        { kind: "fiat", currency: "USD", assetKeys: ["fiat:USD"] },
        0.02,
        { confidence: "low", executionCostBps: 195 },
      ),
      [wrapperPair.childId]: makePairDexRow(
        wrapperPair.childId,
        { kind: "tracked-stablecoin", assetKeys: [wrapperPair.parentId] },
        0.8,
      ),
    });
    const lowParentBaseline = await runCandidateOnInput(lowParentExitInput, undefined, false);
    const parentBaselineExit = lowParentBaseline.evaluatedSet.assets.find(
      (asset) => asset.assetId === wrapperPair.parentId,
    )?.scoreInput.pillars.exit.score ?? null;
    if (parentBaselineExit === null || parentBaselineExit >= 50) {
      throw new Error(
        `Sweep 7a fixture must produce a parent Exit < 50 to exercise below-U50 dominance (got ${String(parentBaselineExit)})`,
      );
    }
    const childStrippedInput = rebuildPairInput(
      {
        [wrapperPair.parentId]: lowParentExitInput.dexLiqMap[wrapperPair.parentId]!,
        [wrapperPair.childId]: makeEmptyDexRow(),
      },
      {
        liveReserveMap: {
          ...(lowParentExitInput.liveReserveMap[wrapperPair.parentId]
            ? { [wrapperPair.parentId]: lowParentExitInput.liveReserveMap[wrapperPair.parentId]! }
            : {}),
        },
        liveReserveProvenanceMap: {
          ...(lowParentExitInput.liveReserveProvenanceMap[wrapperPair.parentId]
            ? { [wrapperPair.parentId]: lowParentExitInput.liveReserveProvenanceMap[wrapperPair.parentId]! }
            : {}),
        },
      },
    );
    const childWeakenedMeta = cloneMetaMap((assetId, meta) => {
      if (assetId !== wrapperPair.childId) return null;
      return {
        ...meta,
        ...(meta.oracleRisk ? { oracleRisk: { ...meta.oracleRisk, reviewedAt: reviewDate(true) } } : {}),
        ...(meta.mintAuthority
          ? {
              mintAuthority: {
                ...meta.mintAuthority,
                review: { ...meta.mintAuthority.review, reviewedAt: reviewDate(true) },
              },
            }
          : {}),
      };
    });
    sweeps.push(
      summarizeSweep(
        "wrapper-child-pillar-loss-under-low-parent",
        1,
        lowParentBaseline,
        await runCandidateOnInput(childStrippedInput, childWeakenedMeta.metaById, false),
        { sameFixedInput: false },
      ),
    );

    // 7b. Parent-paying Exit route when parent Exit depth degrades.
    const healthyParentExitInput = rebuildPairInput({
      [wrapperPair.parentId]: makePairDexRow(
        wrapperPair.parentId,
        { kind: "fiat", currency: "USD", assetKeys: ["fiat:USD"] },
        0.8,
      ),
      [wrapperPair.childId]: makePairDexRow(
        wrapperPair.childId,
        { kind: "tracked-stablecoin", assetKeys: [wrapperPair.parentId] },
        0.8,
      ),
    });
    const healthyParentBaseline = await runCandidateOnInput(healthyParentExitInput, undefined, false);
    sweeps.push(
      summarizeSweep(
        "wrapper-parent-paying-exit-degradation",
        1,
        healthyParentBaseline,
        lowParentBaseline,
        { sameFixedInput: false },
      ),
    );

    // 7c. Immutable strategy-vault mint-review expiry reverts immutableVault (-3) -> vault (-5).
    const immutableVaultMeta = (expiredMintReview: boolean) => cloneMetaMap((assetId, meta) => {
      if (assetId !== wrapperPair.childId || !meta.mintAuthority) return null;
      const freshDate = reviewDate(false);
      const { noLocalIssuance: _omitNoLocalIssuance, ...reviewRest } = meta.mintAuthority.review;
      const { economicCapSemantics: _omitCapSemantics, ...mintRest } = meta.mintAuthority;
      const wrapperControls = (meta.mintAuthority.controls ?? []).filter((control) => control.role === "wrapper");
      return {
        ...meta,
        mintAuthority: {
          ...mintRest,
          authorityPosture: "none-resolved",
          reconciliation: "not-applicable",
          controls: wrapperControls,
          review: {
            ...reviewRest,
            reviewedAt: reviewDate(expiredMintReview),
            confidence: "verified",
          },
          upgradeability: {
            model: "immutable",
            canChangeMintLogic: false,
            controlRef: wrapperControls[0]?.label,
            observedAt: reviewDate(expiredMintReview),
            sources: meta.mintAuthority.review.sources ?? [
              { label: "Synthetic immutable vault source", url: "https://example.com/immutable-vault" },
            ],
          },
        },
        ...(meta.oracleRisk
          ? {
              oracleRisk: {
                ...meta.oracleRisk,
                reviewedAt: freshDate,
                tier: "oracleless",
              },
            }
          : {}),
      };
    });
    const immutableFresh = await runCandidateOnInput(healthyParentExitInput, immutableVaultMeta(false).metaById, false);
    const immutableExpired = await runCandidateOnInput(healthyParentExitInput, immutableVaultMeta(true).metaById, false);
    const freshDiscount = immutableFresh.evaluatedSet.assets.find(
      (asset) => asset.assetId === wrapperPair.childId,
    )?.trace.wrapperParentLimit?.appliedDiscount ?? null;
    const expiredDiscount = immutableExpired.evaluatedSet.assets.find(
      (asset) => asset.assetId === wrapperPair.childId,
    )?.trace.wrapperParentLimit?.appliedDiscount ?? null;
    if (freshDiscount !== 3 || expiredDiscount !== 5) {
      throw new Error(
        `Sweep 7c fixture must exercise immutableVault relief 3 -> 5 (got ${String(freshDiscount)} -> ${String(expiredDiscount)})`,
      );
    }
    sweeps.push(
      summarizeSweep(
        "wrapper-immutable-vault-review-expiry",
        1,
        immutableFresh,
        immutableExpired,
      ),
    );
  }

  if (mode === "all") await runExtendedSweeps();
  return sweeps;

  async function runExtendedSweeps(): Promise<void> {
    const baseInput = captureInput.fixedInput;
    const withoutBaseId = (): Omit<SafetyScoreV9CompilerInput, "baseInputGenerationId"> => {
      const { baseInputGenerationId: _generationId, ...rest } = baseInput;
      return rest;
    };

    // Extended sweep 8: strip all live-reserve rows and provenance, keeping
    // the captured fallback census realistic for configured assets.
    const strippedLiveAssetIds = Object.keys(baseInput.liveReserveMap);
    const liveToFallbackCoins = [
      ...new Set([
        ...baseInput.liveToFallbackCoins,
        ...strippedLiveAssetIds.filter((assetId) => ACTIVE_META_BY_ID.get(assetId)?.liveReservesConfig !== undefined),
      ]),
    ].sort();
    const liveReserveRemovedInput = normalizeSafetyScoreV9CompilerInput({
      ...withoutBaseId(),
      liveReserveMap: {},
      liveReserveProvenanceMap: {},
      liveToFallbackCoins,
    });
    const strippedLiveAssets = strippedLiveAssetIds.length;
    sweeps.push(
      summarizeSweep(
        "live-reserve-removal",
        strippedLiveAssets,
        baseline,
        await runCandidateOnInput(liveReserveRemovedInput, undefined, true),
        { sameFixedInput: false, advisory: true },
      ),
    );

    // Extended sweep 9: remove captured exit-execution route observations
    // from both DEX and redemption route evidence. Meaningful with `--capture`;
    // the offline fixture carries no execution-certificate routes.
    const certificateMutatedAssets = new Set<string>();
    let removedCertificateObservations = 0;
    const withoutCertificateObservations = (observations: unknown): { next: unknown[]; changed: boolean } => {
      if (!Array.isArray(observations)) return { next: [], changed: false };
      const next = observations.filter((observation) => {
        if (observation === null || typeof observation !== "object" || Array.isArray(observation)) return true;
        const hasCertificate = (observation as Record<string, unknown>).executionCertificate !== undefined;
        if (hasCertificate) removedCertificateObservations += 1;
        return !hasCertificate;
      });
      return { next, changed: next.length !== observations.length };
    };
    const dexLiqMap = Object.fromEntries(
      Object.entries(baseInput.dexLiqMap).map(([assetId, row]) => {
        const observations = row.exitRouteObservations;
        if (!Array.isArray(observations)) return [assetId, row];
        const stripped = withoutCertificateObservations(observations);
        if (stripped.changed) certificateMutatedAssets.add(assetId);
        return [assetId, { ...row, exitRouteObservations: stripped.next as typeof observations }];
      }),
    );
    const redemptionBackstopMap = Object.fromEntries(
      Object.entries(baseInput.redemptionBackstopMap).map(([assetId, row]) => {
        const observations = row.capacityProfile?.exitRouteObservations;
        if (!Array.isArray(observations)) return [assetId, row];
        const stripped = withoutCertificateObservations(observations);
        if (stripped.changed) certificateMutatedAssets.add(assetId);
        return [
          assetId,
          row.capacityProfile
            ? { ...row, capacityProfile: { ...row.capacityProfile, exitRouteObservations: stripped.next as typeof observations } }
            : row,
        ];
      }),
    );
    const certificateRemovedInput = normalizeSafetyScoreV9CompilerInput({
      ...withoutBaseId(),
      dexLiqMap,
      redemptionBackstopMap,
      dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(
        dexLiqMap,
        baseInput.dexGenerationId,
      ),
      redemptionPayloadFingerprint: computeRedemptionPayloadFingerprint(
        redemptionBackstopMap,
        baseInput.redemptionGenerationId,
      ),
    });
    const certificateSweep = summarizeSweep(
      "exit-execution-route-removal",
      certificateMutatedAssets.size,
      baseline,
      await runCandidateOnInput(certificateRemovedInput, undefined, true),
      { sameFixedInput: false, advisory: true },
    );
    certificateSweep.mutatedRoutes = removedCertificateObservations;
    sweeps.push(certificateSweep);

    // Extended sweep 10: drop chain-supply rows for the reviewed economic
    // partition inventory.
    const partitionAssetIds = Object.keys(ECONOMIC_PARTITION_V1.inventoryByAsset);
    const chainCirculatingById = { ...baseInput.chainCirculatingById };
    const chainSplitProvenanceById = baseInput.chainSplitProvenanceById
      ? { ...baseInput.chainSplitProvenanceById }
      : undefined;
    const supplyAttribution = { ...baseInput.safetyScoreV9SupplyAttributionById };
    let droppedChainRows = 0;
    for (const assetId of partitionAssetIds) {
      if (chainCirculatingById[assetId] !== undefined) {
        delete chainCirculatingById[assetId];
        droppedChainRows += 1;
      }
      if (chainSplitProvenanceById) delete chainSplitProvenanceById[assetId];
      delete supplyAttribution[assetId];
    }
    const economicPartitionInput = normalizeSafetyScoreV9CompilerInput({
      ...withoutBaseId(),
      chainCirculatingById,
      ...(chainSplitProvenanceById ? { chainSplitProvenanceById } : {}),
      safetyScoreV9SupplyAttributionById: supplyAttribution,
    });
    sweeps.push(
      summarizeSweep(
        "economic-partition-chain-row-drop",
        droppedChainRows,
        baseline,
        await runCandidateOnInput(economicPartitionInput, undefined, true),
        { sameFixedInput: false, advisory: true },
      ),
    );

    // Sweep 11 does not depend on the chain distribution, so one pass covers it.
    if (distribution === "skewed") {
      sweeps.push(...await runEvidenceLossSweeps(baseInput, isCapture, (input) => runCandidateOnInput(input, undefined, isCapture)));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runCliEntrypoint(main, { label: "safety-score-v9:check-monotonicity", usage: USAGE });
}
