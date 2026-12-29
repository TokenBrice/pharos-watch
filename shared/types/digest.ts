import { V9RatingStatusSchema, V9CompactPartialEvidenceSchema, V9EvidencePillarSchema } from "./safety-score-v9-causes";
import { z } from "zod";
import { CoreStablecoinAggregateUniverseSchema, type CoreStablecoinAggregateUniverse } from "./aggregate-universe";
import { DigestSafetyMapUtcDateSchema, type DigestSafetyMapCapture } from "./digest-safety-map-contract";
import type { DepegDirection } from "./peg";
import { DepegEventProjectionEvidenceSchema } from "./depeg-event-projection";
import type { MintBurnFlowsResponse } from "./mint-burn";
import {
  SafetyScorePublicationIdentitySchema,
  SafetyScoreV8PublicationIdentitySchema,
  SafetyScoreV9PublicationIdentitySchema,
  type SafetyScorePublicationIdentity,
  type SafetyScoreV8PublicationIdentity,
  type SafetyScoreV9PublicationIdentity,
} from "./safety-score-publication";

export const DigestKindSchema = z.enum(["daily", "weekly"]);
export type DigestKind = z.output<typeof DigestKindSchema>;

/**
 * Digest generation profile. `standard` is the single writer call (plus the
 * hard-issue corrective); `heavy` adds an evidence audit and a revision pass.
 */
export const DigestLlmProfileSchema = z.enum(["standard", "heavy"]);
export type DigestLlmProfile = z.output<typeof DigestLlmProfileSchema>;

export const DigestSafetyContextSchema = z
  .discriminatedUnion("status", [
    z
      .object({
        status: z.literal("available"),
        expectedModel: z.enum(["v8", "v9"]),
        identity: SafetyScorePublicationIdentitySchema,
        publishedAt: z.number().int().nonnegative(),
        reason: z.null(),
      })
      .strict(),
    z
      .object({
        status: z.literal("unavailable"),
        expectedModel: z.enum(["v8", "v9"]),
        identity: z.null(),
        publishedAt: z.null(),
        reason: z.string().min(1),
      })
      .strict(),
  ])
  .superRefine((context, ctx) => {
    if (context.status === "available" && context.identity.model !== context.expectedModel) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedModel"],
        message: "Digest Safety Score expected model must match its exact publication identity",
      });
    }
  });
export type DigestSafetyContext = z.output<typeof DigestSafetyContextSchema>;

const DigestV9SafetyPillarSchema = z
  .object({
    score: z.number().nullable(),
    aggregationDisposition: V9EvidencePillarSchema.shape.aggregationDisposition,
    pricedUnknown: V9EvidencePillarSchema.shape.pricedUnknown,
    evidenceLevel: z.string(),
    freshness: z.string(),
    reasons: z.array(z.object({ code: z.string(), message: z.string() }).passthrough()),
  })
  .passthrough();

const DigestV9SafetyCapSchema = z
  .object({
    kind: z.string(),
    limit: z.number(),
    reason: z.string(),
    binding: z.boolean(),
  })
  .passthrough();

export const DigestV9SafetyCoinSchema = z
  .object({
    stablecoinId: z.string().optional(),
    symbol: z.string(),
    grade: z.string(),
    score: z.number().nullable(),
    ratingStatus: V9RatingStatusSchema.optional(),
    partialEvidence: V9CompactPartialEvidenceSchema.nullable().optional(),
    pillars: z
      .object({
        backing: DigestV9SafetyPillarSchema,
        exit: DigestV9SafetyPillarSchema,
        control: DigestV9SafetyPillarSchema,
      })
      .passthrough(),
    reasonCodes: z.array(z.string()),
    caps: z.array(DigestV9SafetyCapSchema),
    bindingCap: DigestV9SafetyCapSchema.nullable(),
  })
  .passthrough();

/** Normalized V8 digest coin after legacy snapshot defaults are applied. */
export interface DigestV8SafetyCoin {
  symbol: string;
  grade: string;
  score: number;
  peg: number | null;
  liq: number | null;
}

export type DigestV9SafetyCoin = z.output<typeof DigestV9SafetyCoinSchema>;
export type DigestV9SafetyCap = DigestV9SafetyCoin["caps"][number];

export type DigestSafetyScores =
  | {
      model: "v8";
      mentionedCoins: DigestV8SafetyCoin[];
      medianGrade: string;
      aboveBCount: number;
      fCount: number;
      provenance: SafetyScoreV8PublicationIdentity & { publishedAt: number };
    }
  | {
      model: "v9";
      mentionedCoins: DigestV9SafetyCoin[];
      gradeDistribution: Record<string, number>;
      provenance: SafetyScoreV9PublicationIdentity & { publishedAt: number };
    };

interface DigestGradeTransitionBase {
  historyId: string;
  recordedAt: number;
  stablecoinId?: string;
  symbol: string;
  fromGrade: string;
  toGrade: string;
  fromScore: number | null;
  toScore: number | null;
  mcapUsd: number;
}

export type DigestGradeTransition =
  | (DigestGradeTransitionBase & {
      model: "v8";
      safetyScoreIdentity: SafetyScoreV8PublicationIdentity;
      currentDimensions: {
        peg: number | null;
        liq: number | null;
        resilience: number | null;
        decentralization: number | null;
      };
    })
  | (DigestGradeTransitionBase & {
      model: "v9";
      safetyScoreIdentity: SafetyScoreV9PublicationIdentity;
      currentPillars: DigestV9SafetyCoin["pillars"];
      reasonCodes: string[];
      caps: DigestV9SafetyCap[];
      bindingCap: DigestV9SafetyCap | null;
    });

export const DigestEventPeriodSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
}).refine((period) => period.start < period.end, "Event periods must be nonempty and half-open");
export type DigestEventPeriod = z.output<typeof DigestEventPeriodSchema>;

export const DigestGradeTransitionAccountingSchema = z.discriminatedUnion("complete", [
  z.object({
    complete: z.literal(true),
    window: DigestEventPeriodSchema,
    safetyScoreIdentity: SafetyScorePublicationIdentitySchema,
    count: z.number().int().nonnegative(),
    identities: z.array(z.object({
      historyId: z.string().min(1),
      recordedAt: z.number().int().nonnegative(),
    })),
  }),
  z.object({
    complete: z.literal(false),
    window: DigestEventPeriodSchema,
    reason: z.string().min(1),
  }),
]).superRefine((accounting, ctx) => {
  if (!accounting.complete) return;
  const ids = new Set(accounting.identities.map((entry) => entry.historyId));
  if (ids.size !== accounting.count || ids.size !== accounting.identities.length ||
      accounting.identities.some((entry) =>
        entry.recordedAt < accounting.window.start || entry.recordedAt >= accounting.window.end)) {
    ctx.addIssue({ code: "custom", message: "Transition census must reconcile distinct identities inside its window" });
  }
});
export type DigestGradeTransitionAccounting = z.output<typeof DigestGradeTransitionAccountingSchema>;

export type DigestEditorialCandidateKind = Exclude<DigestSignalChange["kind"], "gauge">;
export type DigestEditorialCandidateNovelty = DigestStoryCluster["novelty"];
export type DigestEditorialCandidateConfidence = DigestStoryCluster["confidence"];
export type DigestEditorialCandidateArtifactRisk = DigestStoryCluster["artifactRisk"];

export interface DigestEditorialCandidate {
  id: string;
  kind: DigestEditorialCandidateKind;
  stablecoinId?: string;
  title: string;
  symbols: string[];
  impactScore: number;
  novelty: DigestEditorialCandidateNovelty;
  confidence: DigestEditorialCandidateConfidence;
  artifactRisk: DigestEditorialCandidateArtifactRisk;
  headlineFacts: string[];
  whyItMatters: string;
  suppressReason?: string;
}

export const DigestRedemptionBackstopContextSchema = z.object({
  stablecoinId: z.string(),
  symbol: z.string(),
  effectiveExitScore: z.number().nullable(),
  immediateCapacityUsd: z.number().nullable(),
  immediateCapacityRatio: z.number().nullable(),
  queueEnabled: z.boolean().optional(),
  settlementDelaySec: z.number().nonnegative().nullable().optional(),
  feeBps: z.number().nullable().optional(),
  routeFamily: z.string().optional(),
  slippage1mBps: z.number().nullable().optional(),
});
export type DigestRedemptionBackstopContext = z.infer<typeof DigestRedemptionBackstopContextSchema>;

export const DigestChainSupplyRotationSchema = z.object({
  chainId: z.string(),
  currentMcapUsd: z.number(),
  change7dUsd: z.number(),
  change7dPct: z.number().nullable(),
  topMovers: z.array(z.object({
    stablecoinId: z.string().optional(),
    symbol: z.string(),
    change7dUsd: z.number(),
  })).optional(),
});
export type DigestChainSupplyRotation = z.infer<typeof DigestChainSupplyRotationSchema>;

export const DigestStoryClusterSchema = z.object({
  id: z.string(),
  kind: z.enum(["coin", "macro"]),
  stablecoinId: z.string().optional(),
  symbols: z.array(z.string()),
  title: z.string(),
  impactScore: z.number(),
  corroboratingPipelines: z.array(z.string()),
  artifactRisk: z.enum(["none", "low", "medium", "high"]),
  novelty: z.enum([
    "new",
    "worsening",
    "improving",
    "reversal",
    "accelerating",
    "decelerating",
    "recurring",
    "chronic",
    "structural",
  ]),
  confidence: z.enum(["high", "medium", "low"]),
  headlineFacts: z.array(z.string()),
  whyItMatters: z.string(),
  memberCandidateIds: z.array(z.string()),
  exitContext: DigestRedemptionBackstopContextSchema.optional(),
  suppressReason: z.string().optional(),
});
export type DigestStoryCluster = z.infer<typeof DigestStoryClusterSchema>;

const DigestSupplyCheckpointSchema = z.object({
  quantity: z.number().finite().nonnegative(),
  observedAt: z.number().int().positive(),
});

export const DigestSupplyQuantityEvidenceSchema = z.object({
  basis: z.literal("native-quantity"),
  current: DigestSupplyCheckpointSchema,
  weekAgo: DigestSupplyCheckpointSchema,
  dayAgo: DigestSupplyCheckpointSchema.optional(),
  valuationPriceUsd: z.number().finite().positive(),
  valuationObservedAt: z.number().int().positive(),
});
export type DigestSupplyQuantityEvidence = z.output<typeof DigestSupplyQuantityEvidenceSchema>;

export interface DigestDataQuality {
  generatedAt: number;
  stablecoinsCacheUpdatedAt: number | null;
  stablecoinsCacheAgeSec: number | null;
  degradedSources?: string[];
  windows: {
    blacklistActivity: { label: string; start: number; end: number };
    mintBurnFlows: { label: string; start: number | null; end: number | null };
    supplyVelocity: { label: string; dates: number[] };
    psi: { label: string; sampleAt: number | null; dailySnapshotAt: number | null };
  };
}




export interface DigestCalmNarrativeFrame {
  label: string;
  detail: string;
  candidateId?: string;
}

export interface DigestEditorialAudit {
  topCandidateIds: string[];
  usableCandidateIds: string[];
  suppressedCandidateIds: string[];
  momentumCandidateIds: string[];
  requiredLeadCandidateIds?: string[];
  /** "hard:/soft:" prefixed reasons for today's lead requirements. */
  leadRequirementReasons?: string[];
  /** Symbols demoted from hard lead to mention-only by the lead quota. */
  demotedLeadMentionTokens?: string[];
  leadCandidateId?: string | null;
  leadCandidateTitle?: string | null;
  usedCandidateIds?: string[];
  modelSuppressedCandidateIds?: string[];
  qualityIssueCodes?: string[];
}


export const DigestSupplyCoverageSchema = z.object({
  complete: z.boolean(),
  observedCount: z.number().int().nonnegative(),
  unavailableCount: z.number().int().nonnegative(),
  /** Core members carried by the outage fallback (`supplyRestoreMode`): weights, not this run's observations. */
  carriedCount: z.number().int().nonnegative().optional(),
  carriedIds: z.array(z.string()).optional(),
  /** SHA-256 of JSON [aggregateUniverse, sorted full-universe member IDs]. */
  memberFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).refine((coverage) => !coverage.complete || coverage.unavailableCount === 0, {
  message: "Complete supply cannot have unavailable members",
}).refine((coverage) => !coverage.complete || (coverage.carriedCount ?? 0) === 0, {
  message: "Complete supply cannot have carried members",
}).refine((coverage) => coverage.carriedCount == null || (coverage.carriedIds?.length ?? 0) === coverage.carriedCount, {
  message: "Carried supply ids must name every carried member",
});

export const DigestMcap7dDeltaCoverageSchema = z.object({
  coveredCoins: z.number().int().nonnegative(),
  totalCoins: z.number().int().nonnegative(),
  coveredMcapUsd: z.number().nonnegative(),
}).refine((coverage) => coverage.coveredCoins <= coverage.totalCoins, {
  message: "Covered supply members cannot exceed the universe",
});

const DigestTopDepegSchema = z.object({
  stablecoinId: z.string().optional(),
  symbol: z.string(),
  /** Signed peak deviation of the open event (kept for archived-row compatibility). */
  bps: z.number(),
  direction: z.string().optional(),
  mcapUsd: z.number(),
  startedAt: z.number().optional(),
  peakBasis: DepegEventProjectionEvidenceSchema.shape.peakBasis,
  /** Signed deviation computed from the live price vs the reference the event is currently measured against. */
  currentBps: z.number().optional(),
  /**
   * Reference the live deviation was measured against. USD-quoted events use the
   * current authoritative reference; native-quote events use the event-native
   * reference. Absent when no current reference was usable and on legacy rows.
   */
  pegReference: z.number().positive().optional(),
  /** "current" when a USD-quoted reference was re-read this run; such editions compare across reference drift. */
  pegReferenceBasis: z.literal("current").optional(),
  priceObservedAt: z.number().optional(),
  /** Prices and deviations share the event's quote domain, never an inferred USD peg. */
  quoteMode: z.enum(["native-peg", "usd"]).optional(),
  peakPriceNative: z.number().positive().optional(),
  currentPriceNative: z.number().positive().optional(),
  /** Which deviation severity decisions were made on: live price ("current") or the stored peak ("peak-fallback"). */
  severityBasis: z.enum(["current", "peak-fallback"]).optional(),
});

const DigestBiggestSupplyChangeSchema = z.object({
  id: z.string().optional(),
  symbol: z.string(),
  name: z.string(),
  changeUsd: z.number(),
  currentMcap: z.number(),
  quantityEvidence: DigestSupplyQuantityEvidenceSchema.optional(),
});

const DigestIndexComponentsSchema = z.object({
  severity: z.number().nullable(),
  breadth: z.number().nullable(),
  stressBreadth: z.number().nullable().optional(),
  trend: z.number().nullable(),
});

const DigestStabilityIndexSchema = z.object({
  score: z.number(),
  band: z.string(),
  components: DigestIndexComponentsSchema,
});

const DigestYieldAnomalySchema = z.object({
  symbol: z.string(),
  currentApy: z.number(),
  apy7d: z.number().nullable(),
  /** Mean of the last 7 days' samples where `apy7d` is a return; null when unmeasured. */
  apy7dAverage: z.number().nullable().optional(),
  apy30d: z.number(),
  warnings: z.array(z.string()),
});

const DigestLiquidityShiftSchema = z.object({
  symbol: z.string(),
  currentScore: z.number(),
  previousScore: z.number(),
  scoreDelta: z.number(),
  currentTvl: z.number(),
  // Added with the #179 liquidity admission gate; archived rows predate them.
  /** Fractional raw-TVL change over the compared day, e.g. -0.42. */
  tvlChangePct: z.number().nullable().optional(),
  /** Composite score move implied by the TVL change under log-scale TVL Depth. */
  expectedScoreDeltaFromTvl: z.number().nullable().optional(),
  /** Coverage provenance of the newer row (primary or mixed). */
  coverageClass: z.string().optional(),
  coverageConfidence: z.number().optional(),
});

const DigestSupplyVelocitySchema = z.object({
  coin: z.string(),
  change1d: z.number(),
  change7d: z.number(),
  quantityEvidence: DigestSupplyQuantityEvidenceSchema.optional(),
  signal: z.string(),
});

const DigestResolvedDepegSchema = z.object({
  symbol: z.string(),
  peakBps: z.number(),
  durationHours: z.number(),
  mcapUsd: z.number(),
});

export interface DigestInputData {
  digestVersion?: number;
  aggregateUniverse?: CoreStablecoinAggregateUniverse;
  totalMcapUsd: number;
  /** totalMcapUsd is a known subtotal, not a complete market total unless coverage is complete. */
  supplyCoverage?: z.infer<typeof DigestSupplyCoverageSchema>;
  /** Null when no core coin carries both current and prior-week supply (no comparison pair). */
  mcap7dDelta: number | null;
  /**
   * Basis of `mcap7dDelta`: core coins carrying a prior-week supply bucket and
   * their current market cap. A coin without a baseline is excluded from both
   * sides of the delta, so `coveredMcapUsd` — not `totalMcapUsd` — is the
   * denominator of any published 7-day percentage.
   */
  mcap7dDeltaCoverage?: z.infer<typeof DigestMcap7dDeltaCoverageSchema>;
  totalMcapAth?: {
    value: number;
    date: number;
    daysAgo: number;
  };
  dataQuality?: DigestDataQuality;
  /** Deterministic caveat ledger (coverage, partial band-stable flags, missing windows) kept out of prose unless lead-critical. */
  dataNotes?: string[];
  editorialCandidates?: DigestEditorialCandidate[];
  /** Multi-pipeline story clusters joining coin and macro signals before lead selection. */
  storyClusters?: DigestStoryCluster[];
  /** Redemption backstop and $1M DEX execution slippage context attached to stressed coins. */
  redemptionBackstops?: DigestRedemptionBackstopContext[];
  /** 7-day chain-level stablecoin supply rotation computed from the stablecoins cache. */
  chainSupplyRotation?: DigestChainSupplyRotation[];
  changeSummary?: DigestChangeSummary;
  nextTriggers?: DigestNextTrigger[];
  forwardLookOutcomes?: DigestForwardLookOutcome[];
  riskTape?: DigestRiskTapeItem[];
  calmNarrativeFrame?: DigestCalmNarrativeFrame;
  editorialAudit?: DigestEditorialAudit;
  degradedSources?: string[];
  safetyContext?: DigestSafetyContext;
  /** Dated, capture-matched Safety Score map used by this exact edition. */
  safetyMap?: DigestSafetyMapCapture;
  /** Curated cause annotations for coins in the depeg set (why it broke). */
  causeContext?: {
    stablecoinId: string;
    symbol: string;
    kind: string;
    label: string;
    date: string;
    href?: string;
  }[];
  /** Chronic ledger: ongoing depegs the reader has already seen as headlines. */
  standingConditions?: DigestStandingCondition[];
  /** Uncapped tracked open-event count; null when the query is unavailable. */
  activeDepegCount: number | null;
  /** Uncapped recovered-event count, before market-cap/severity/display filters. */
  resolvedDepegCount?: number | null;
  /** Full incident identities for weekly deduplication; absent on legacy editions. */
  depegSignalKeys?: DigestSnapshotInputData["depegSignalKeys"];
  topDepegs: (z.output<typeof DigestTopDepegSchema> & {
    direction?: DepegDirection;
    /** Continuous multi-fragment incident onset when earlier than physical fragment startedAt. */
    incidentStartedAt?: number;
    ageHours?: number;
    impactScore?: number;
    peakBps?: number;
    peakPriceUsd?: number;
    currentPriceUsd?: number;
    suppressReason?: string;
  })[];
  biggestSupplyChange: (z.output<typeof DigestBiggestSupplyChangeSchema> & { id: string }) | null;
  stabilityIndex: z.output<typeof DigestStabilityIndexSchema> | null;
  yesterdayIndex: { score: number; band: string } | null;
  blacklistActivity?: {
    eventCount: number;
    /** Promotion is editorial only; all observed events remain in accounting. */
    editorialEligible?: boolean;
    /** Sum of the known amounts only: a lower bound when `unpricedEventCount > 0`. */
    totalAmountUsd: number;
    /** Events whose USD amount could not be priced; their `amountUsd` is null. */
    unpricedEventCount?: number;
    freezeCount?: number;
    destroyCount?: number;
    freezeAmountUsd?: number;
    destroyAmountUsd?: number;
    freezeUnpricedCount?: number;
    destroyUnpricedCount?: number;
    byIssuerChain?: {
      symbol: string;
      chain: string;
      eventCount: number;
      amountUsd: number;
      unpricedEventCount?: number;
      freezeCount: number;
      destroyCount: number;
    }[];
    median30dAmountUsd?: number | null;
    median30dEventCount?: number | null;
    topEvents: { symbol: string; chain: string; type: "blacklist" | "destroy"; amountUsd: number | null }[];
  };
  supplyVelocity?: (z.output<typeof DigestSupplyVelocitySchema> & { stablecoinId?: string })[];
  supplyChanges7d?: {
    /** Present on current captures; archived rows keep the symbol-only shape. */
    stablecoinId?: string;
    coin: string;
    change7d: number;
    quantityEvidence?: DigestSupplyQuantityEvidence;
  }[];
  safetyScores?: DigestSafetyScores;
  resolvedDepegs?: (z.output<typeof DigestResolvedDepegSchema> & {
    stablecoinId?: string;
    direction?: DepegDirection;
    startedAt?: number;
    endedAt?: number;
    impactScore?: number;
  })[];
  mintBurnFlows?: {
    gaugeScore: number;
    gaugeBand: string;
    /** Exact source capture; absent on archived editions that predate provenance. */
    provenance?: {
      window: NonNullable<MintBurnFlowsResponse["window"]> | null;
      /** Producer cache publication timestamp; not a unique generation ID. */
      publishedAt: number;
      /** Producer body clock; unavailable on legacy or unreadable payloads. */
      updatedAt: number | null;
    };
    // `report-card-cache` is retained only for archived digest snapshots.
    classificationSource?: "safety-score-v9-publication" | "report-card-cache" | "unavailable";
    classificationReason?: string | null;
    safetyScoreIdentity?: SafetyScorePublicationIdentity | null;
    flightToQuality: {
      active: boolean;
      safeNetUsd: number;
      riskyNetUsd: number;
    };
    /** Share of core stablecoin market cap covered by the scored gauge cohort (0-100). */
    scoredShareOfMarketPct?: number | null;
    /** True when USDT is outside the scored Bank Run Gauge cohort. */
    usdtOutsideGauge?: boolean;
    /** Exact linear gauge point contributors (`intensity * gaugeWeightShare`). */
    topContributors?: {
      stablecoinId?: string;
      symbol: string;
      contributionPts: number;
      net24hUsd: number;
      intensity?: number;
    }[];
    topPressure: {
      stablecoinId?: string;
      symbol: string;
      intensity: number;
      net24hUsd: number;
      /** Share of the published scored weight; absent on archived captures. */
      gaugeWeightShare?: number | null;
      /** Exact linear contribution to the Bank Run Gauge (`intensity * gaugeWeightShare`). */
      gaugeContributionPts?: number | null;
      /** Unclamped multiple of the coin's 30d baseline flow pace. */
      baselineMultiple?: number | null;
      baselineDataDays?: number | null;
    }[];
    topChains?: {
      chainId: string;
      netUsd: number;
      topCoins?: { symbol: string; netUsd: number }[];
    }[];
  };
  dewsStress?: {
    bandCounts: { calm: number; watch: number; alert: number; warning: number; danger: number };
    /** Prior generation's distribution, or null when no prior rows were observed. */
    yesterdayBandCounts: { calm: number; watch: number; alert: number; warning: number; danger: number } | null;
    /** Full admitted ALERT+ known-supply subtotal; null when no supply was observed. */
    alertPlusMcapUsd?: number | null;
    alertPlusSupplyCoverage?: z.infer<typeof DigestSupplyCoverageSchema>;
    /** Full rank-changing census before presentation slicing; null if no coin has a reading 24 hours earlier. */
    bandChangeCount?: number | null;
    /** Coins with and without that earlier reading. */
    bandChangeCoverage?: { complete: boolean; observedCount: number; unavailableCount: number };
    bandChanges: {
      stablecoinId?: string;
      symbol: string;
      from: string;
      to: string;
      score: number;
      topDriver: string;
      driverDelta?: number | null;
      mcapUsd?: number;
    }[];
    elevatedCoins: {
      stablecoinId?: string;
      symbol: string;
      band: string;
      score: number;
      mcapUsd: number;
      topSignals?: { name: string; value: number }[];
      changeFromYesterday?: number;
    }[];
  };
  historicalContext?: {
    psiPrecedent: {
      lastSeenDate: number;
      lastSeenDaysAgo: number;
      lastSeenScore: number;
      lastSeenBand: string;
    } | null;
    psiBandStreak: number;
    /** Days from the first core-universe digest to today: the window the PSI precedent query reads. */
    digestTrackingDays: number;
    supplyMoverContext: {
      allTimeHighMcap: number;
      allTimeHighDate: number;
      largestWeeklyChange: number;
      largestWeeklyChangeDate: number;
      largestWeeklyChangeDaysAgo: number;
    } | null;
  };
  psiContributors?: {
    symbol: string;
    bps: number;
    mcapUsd: number;
    marketImpact: number;
  }[];
  gradeTransitions?: DigestGradeTransition[];
  /** Complete slim organic census; gradeTransitions is a presentation-only top five. */
  gradeTransitionAccounting?: DigestGradeTransitionAccounting;
  yieldAnomalies?: (z.output<typeof DigestYieldAnomalySchema> & {
    stablecoinId?: string;
    mcapUsd: number;
    yieldSource?: string | null;
    sourceTvlUsd?: number | null;
    apyBase?: number | null;
    apyReward?: number | null;
    excessYield?: number | null;
  })[];
  liquidityShifts?: (Required<z.output<typeof DigestLiquidityShiftSchema>> & {
    stablecoinId?: string;
    previousTvl: number;
    mcapUsd: number;
  })[];
  crossDayTrends?: {
    psiTrajectory: { date: string; score: number; band: string }[];
    mcapTrajectory: { date: string; mcapUsd: number }[];
    gaugeTrajectory: { date: string; gaugeScore: number }[] | null;
  };
}

const DigestRiskTapeToneSchema = z.enum(["critical", "warning", "neutral", "positive"]);

export const DigestRiskTapeItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.string(),
  tone: DigestRiskTapeToneSchema,
  detail: z.string().optional(),
});
export type DigestRiskTapeItem = z.infer<typeof DigestRiskTapeItemSchema>;

const DigestSignalChangeSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum([
    "depeg",
    "resolved-depeg",
    "psi",
    "supply",
    "mint-burn",
    "dews",
    "grade",
    "yield",
    "liquidity",
    "blacklist",
    "market",
    "gauge",
  ]),
  symbols: z.array(z.string()),
  detail: z.string(),
});
export type DigestSignalChange = z.infer<typeof DigestSignalChangeSchema>;

export const DigestChangeSummarySchema = z.object({
  previousDate: z.string().nullable().optional(),
  newSignals: z.array(DigestSignalChangeSchema),
  worsenedSignals: z.array(DigestSignalChangeSchema),
  improvedSignals: z.array(DigestSignalChangeSchema),
  resolvedSignals: z.array(DigestSignalChangeSchema),
  repeatedSignals: z.array(DigestSignalChangeSchema),
});
export type DigestChangeSummary = z.infer<typeof DigestChangeSummarySchema>;

export const DigestNextTriggerSchema = z.object({
  id: z.string(),
  label: z.string(),
  metric: z.enum(["depeg-bps", "supply-1d-usd", "supply-7d-usd", "bank-run-gauge", "dews-band", "psi-score", "yield-apy", "liquidity-score"]),
  comparator: z.enum(["abs-gte", "gte", "lte", "lt", "band-gte"]),
  thresholdLabel: z.string(),
  thresholdValue: z.number().optional(),
  supplyValuationPriceUsd: z.number().finite().positive().optional(),
  symbol: z.string().optional(),
  stablecoinId: z.string().optional(),
  candidateId: z.string().optional(),
  /** Consecutive prior editions that carried this trigger unchanged (TTL input). */
  repeatedCount: z.number().optional(),
  rationale: z.string(),
  detail: z.string(),
});
export type DigestNextTrigger = z.infer<typeof DigestNextTriggerSchema>;

export const DigestStandingConditionSchema = z.object({
  stablecoinId: z.string().optional(),
  symbol: z.string(),
  ageDays: z.number(),
  currentBps: z.number().optional(),
  peakBps: z.number().optional(),
  mcapUsd: z.number().optional(),
});
export type DigestStandingCondition = z.infer<typeof DigestStandingConditionSchema>;

export const DigestForwardLookOutcomeSchema = z.object({
  id: z.string(),
  triggerId: z.string(),
  label: z.string(),
  metric: DigestNextTriggerSchema.shape.metric.optional(),
  status: z.enum(["hit", "missed", "pending", "expired", "unavailable"]),
  detail: z.string(),
  sourceDate: z.string().nullable().optional(),
});
export type DigestForwardLookOutcome = z.infer<typeof DigestForwardLookOutcomeSchema>;

export const DigestRiskSignalSchema = z.object({
  kind: z.literal("depeg"),
  stablecoinId: z.string().optional(),
  symbol: z.string(),
  bps: z.number(),
  mcapUsd: z.number().nullable(),
  severity: z.enum(["critical", "watch"]),
  severityBasis: z.enum(["current", "peak-fallback"]).optional(),
  peakBasis: DepegEventProjectionEvidenceSchema.shape.peakBasis,
  activeCount: z.number().nullable().optional(),
  date: z.string().nullable().optional(),
});
export type DigestRiskSignal = z.infer<typeof DigestRiskSignalSchema>;

/** Normalized wire output shape of `/api/daily-digest`, without its runtime defaulting transform. */
export const DailyDigestResponseOutputSchema = z.object({
  digest: z.string().nullable(),
  digestTitle: z.string().nullable(),
  digestExtended: z.string().nullable(),
  generatedAt: z.number().nullable(),
  editionNumber: z.number().nullable(),
  riskSignal: DigestRiskSignalSchema.nullable(),
  changeSummary: DigestChangeSummarySchema.nullable(),
  nextTriggers: z.array(DigestNextTriggerSchema).nullable(),
  forwardLookOutcomes: z.array(DigestForwardLookOutcomeSchema).nullable(),
  riskTape: z.array(DigestRiskTapeItemSchema).nullable(),
  standingConditions: z.array(DigestStandingConditionSchema).nullable(),
});

export const DailyDigestResponseSchema = z
  .object({
    digest: z.string().nullable(),
    digestTitle: z.string().nullable().optional(),
    digestExtended: z.string().nullable().optional(),
    generatedAt: z.number().nullable().optional(),
    editionNumber: z.number().nullable().optional(),
    riskSignal: DigestRiskSignalSchema.nullable().optional(),
    changeSummary: DigestChangeSummarySchema.nullable().optional(),
    nextTriggers: z.array(DigestNextTriggerSchema).nullable().optional(),
    forwardLookOutcomes: z.array(DigestForwardLookOutcomeSchema).nullable().optional(),
    riskTape: z.array(DigestRiskTapeItemSchema).nullable().optional(),
    standingConditions: z.array(DigestStandingConditionSchema).nullable().optional(),
  })
  .transform((value) => ({
    digest: value.digest,
    digestTitle: value.digestTitle ?? null,
    digestExtended: value.digestExtended ?? null,
    generatedAt: value.generatedAt ?? null,
    editionNumber: value.editionNumber ?? null,
    riskSignal: value.riskSignal ?? null,
    changeSummary: value.changeSummary ?? null,
    nextTriggers: value.nextTriggers ?? null,
    forwardLookOutcomes: value.forwardLookOutcomes ?? null,
    riskTape: value.riskTape ?? null,
    standingConditions: value.standingConditions ?? null,
  }));
export type DailyDigestResponse = z.infer<typeof DailyDigestResponseSchema>;

const DigestModelProvenanceSchema = z.object({ servedModel: z.string().nullable().optional() });

export const DigestArchiveEntrySchema = z.object({
  llm: DigestModelProvenanceSchema.optional(),
  digestText: z.string(),
  digestTitle: z.string().nullable(),
  digestExtended: z.string().nullable(),
  generatedAt: z.number(),
  psiScore: z.number().nullable(),
  psiBand: z.string().nullable(),
  totalMcapUsd: z.number().nullable(),
  supplyCoverage: DigestSupplyCoverageSchema.optional(),
  riskSignal: DigestRiskSignalSchema.nullable().optional(),
  nextTriggers: z.array(DigestNextTriggerSchema).nullable().optional(),
  forwardLookOutcomes: z.array(DigestForwardLookOutcomeSchema).nullable().optional(),
  riskTape: z.array(DigestRiskTapeItemSchema).nullable().optional(),
  digestType: DigestKindSchema.optional(),
  editionNumber: z.number().optional(),
  weekStart: DigestSafetyMapUtcDateSchema.optional().catch(undefined),
  weekEnd: DigestSafetyMapUtcDateSchema.optional().catch(undefined),
  /**
   * Editorial style policy that produced the edition. Absent on editions
   * authored before the policy existed; those read back as `pre-policy` rather
   * than being back-filled, so an archive edition is never claimed to have
   * followed rules that did not exist. See docs/editorial-style.md.
   */
  editorialStyleVersion: z.string().optional(),
  editorialStyleHash: z.string().optional(),
});
export type DigestArchiveEntry = z.infer<typeof DigestArchiveEntrySchema>;

// Cursor: insertion horizon, full row count, rows scanned, last generation/id.
// Internal sentinels count toward traversal and edition numbering, not output.
export const DigestArchiveCursorSchema = z.tuple([
  z.number().int().nonnegative().safe(),
  z.number().int().nonnegative().safe(),
  z.number().int().nonnegative().safe(),
  z.number().int().nonnegative().safe(),
  z.number().int().positive().safe(),
]);
export const DigestArchivePaginationSchema = z.object({
  horizon: z.number().int().nonnegative().safe(),
  total: z.number().int().nonnegative().safe(),
  scanned: z.number().int().nonnegative().safe(),
  nextCursor: z.string().nullable(),
});

export const DigestArchiveResponseSchema = z.object({
  digests: z.array(DigestArchiveEntrySchema),
  pagination: DigestArchivePaginationSchema.optional(),
});
export type DigestArchiveResponse = z.infer<typeof DigestArchiveResponseSchema>;

export const DigestPromoEditionSchema = z.object({
  digestTitle: z.string().nullable(),
  editionNumber: z.number().int().positive(),
  generatedAt: z.number().int().nonnegative(),
  slug: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type DigestPromoEdition = z.infer<typeof DigestPromoEditionSchema>;

export const DigestPromoResponseSchema = z.object({
  latest: DigestPromoEditionSchema.extend({ excerpt: z.string().nullable() }).nullable(),
  previousEditions: z.array(DigestPromoEditionSchema).max(2),
});
export type DigestPromoResponse = z.infer<typeof DigestPromoResponseSchema>;

/**
 * Build-time digest archive written to data/digests.json. Older snapshots may
 * omit edition metadata, so parsing deliberately normalizes those fields to
 * the same defaults used by the sync producer.
 */
export const DigestStoredSnapshotSchema = z.array(
  z.object({
    llm: DigestArchiveEntrySchema.shape.llm,
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:-weekly)?$/),
    title: DigestArchiveEntrySchema.shape.digestTitle.unwrap(),
    text: DigestArchiveEntrySchema.shape.digestText,
    extended: DigestArchiveEntrySchema.shape.digestExtended.unwrap(),
    generatedAt: DigestArchiveEntrySchema.shape.generatedAt,
    digestType: DigestArchiveEntrySchema.shape.digestType.default("daily"),
    editionNumber: DigestArchiveEntrySchema.shape.editionNumber.default(0),
    /**
     * Absent on editions authored before the policy. Storage stays optional and
     * archives are never back-filled; the `pre-policy` sentinel is computed at
     * the API and UI read boundary, never written into the snapshot.
     */
    editorialStyleVersion: DigestArchiveEntrySchema.shape.editorialStyleVersion,
    editorialStyleHash: DigestArchiveEntrySchema.shape.editorialStyleHash,
  }),
);
export type DigestContentEntry = z.infer<typeof DigestStoredSnapshotSchema>[number];

const DigestV8SafetyProvenanceSchema = SafetyScoreV8PublicationIdentitySchema.extend({
  publishedAt: z.number().int().nonnegative(),
});

const DigestV9SafetyProvenanceSchema = SafetyScoreV9PublicationIdentitySchema.extend({
  publishedAt: z.number().int().nonnegative(),
});

const DigestV8SafetyScoresSnapshotSchema = z
  .object({
    model: z.literal("v8").optional(),
    mentionedCoins: z.array(
      z
        .object({
          symbol: z.string(),
          grade: z.string().optional(),
          score: z.number().optional(),
          peg: z.number().nullable().optional(),
          liq: z.number().nullable().optional(),
        })
        .passthrough(),
    ),
    medianGrade: z.string(),
    aboveBCount: z.number(),
    fCount: z.number(),
    provenance: DigestV8SafetyProvenanceSchema.optional(),
  })
  .passthrough();

const DigestV9SafetyScoresSnapshotSchema = z
  .object({
    model: z.literal("v9"),
    mentionedCoins: z.array(DigestV9SafetyCoinSchema),
    gradeDistribution: z.record(z.string(), z.number()),
    provenance: DigestV9SafetyProvenanceSchema,
  })
  .passthrough();

// Validate the impactful fields actually rendered by digest-snapshot.tsx so
// snapshot drift/corruption is caught at the contract boundary, while keeping
// .passthrough() to preserve the many other DigestInputData fields untouched.
// Fields are optional (the consumer applies ?? fallbacks and older snapshots
// may omit them); the goal is type-safety, not presence enforcement.
const DigestSnapshotInputDataSchema = z
  .object({
    aggregateUniverse: CoreStablecoinAggregateUniverseSchema.optional(),
    totalMcapUsd: z.number().optional(),
    supplyCoverage: DigestSupplyCoverageSchema.optional(),
    mcap7dDelta: z.number().nullable().optional(),
    mcap7dDeltaCoverage: DigestMcap7dDeltaCoverageSchema.optional(),
    activeDepegCount: z.number().nullable().optional(),
    resolvedDepegCount: z.number().nullable().optional(),
    depegSignalKeys: z.object({
      active: z.array(z.string()).nullable(),
      resolved: z.array(z.string()).nullable(),
    }).optional(),
    degradedSources: z.array(z.string()).optional(),
    dataNotes: z.array(z.string()).optional(),
    redemptionBackstops: z.array(DigestRedemptionBackstopContextSchema).optional(),
    chainSupplyRotation: z.array(DigestChainSupplyRotationSchema).optional(),
    storyClusters: z.array(DigestStoryClusterSchema).optional(),
    changeSummary: DigestChangeSummarySchema.optional(),
    nextTriggers: z.array(DigestNextTriggerSchema).optional(),
    forwardLookOutcomes: z.array(DigestForwardLookOutcomeSchema).optional(),
    riskTape: z.array(DigestRiskTapeItemSchema).optional(),
    safetyContext: DigestSafetyContextSchema.optional(),
    // The frontend accepts pre-cutover aliases and performs its own complete,
    // capture-matched parse before rendering; preserve that raw compatibility here.
    safetyMap: z.unknown().optional(),
    topDepegs: z.array(DigestTopDepegSchema.passthrough()).optional(),
    standingConditions: z.array(DigestStandingConditionSchema).optional(),
    stabilityIndex: DigestStabilityIndexSchema.extend({
      components: DigestIndexComponentsSchema.passthrough(),
    }).passthrough().nullable().optional(),
    biggestSupplyChange: DigestBiggestSupplyChangeSchema.passthrough().nullable().optional(),
    safetyScores: z
      .union([DigestV9SafetyScoresSnapshotSchema, DigestV8SafetyScoresSnapshotSchema])
      .optional(),
    yieldAnomalies: z.array(DigestYieldAnomalySchema.passthrough()).optional(),
    liquidityShifts: z.array(DigestLiquidityShiftSchema.passthrough()).optional(),
    supplyVelocity: z.array(DigestSupplyVelocitySchema.passthrough()).optional(),
    resolvedDepegs: z.array(DigestResolvedDepegSchema.passthrough()).optional(),
  })
  .passthrough();

export type DigestSnapshotInputData = z.infer<typeof DigestSnapshotInputDataSchema>;

const DigestSnapshotDepegEventSchema = z.object({
  stablecoinId: z.string(),
  symbol: z.string(),
  direction: z.string(),
  peakDeviationBps: z.number(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
});

const DigestSnapshotBlacklistEventSchema = z.object({
  stablecoin: z.string(),
  chainName: z.string(),
  eventType: z.string(),
  address: z.string(),
  amountNative: z.number().nullable(),
  amountUsdAtEvent: z.number().nullable(),
  amountStatus: z.string(),
  timestamp: z.number(),
});

export const DigestWeeklySnapshotSummarySchema = z.object({
  weekStart: z.string(),
  weekEnd: z.string(),
  dailyEditionCount: z.number().int().nonnegative(),
  psiRange: z.object({
    min: z.number().nullable(),
    max: z.number().nullable(),
    start: z.number().nullable(),
    end: z.number().nullable(),
    dominantBand: z.string().nullable(),
    observedDays: z.number().int().nonnegative().nullable(),
  }).nullable().optional(),
  mcapRange: z.object({
    startUsd: z.number().nullable(),
    endUsd: z.number().nullable(),
    changeUsd: z.number().nullable(),
    changePct: z.number().nullable(),
    unavailableReason: z.string().nullable().optional(),
  }).nullable().optional(),
  gaugeRange: z.object({
    min: z.number(),
    max: z.number(),
  }).nullable().optional(),
  uniqueDepegSignals: z.number().int().nonnegative().nullable().optional(),
  blacklistSummary: z.object({
    totalEvents: z.number().int().nonnegative().nullable(),
    knownAmountUsd: z.number().nullable(),
    coverageComplete: z.boolean(),
    unavailableReason: z.string().nullable().optional(),
  }).nullable().optional(),
  forwardLookScoreboard: z.object({
    hit: z.number().int().nonnegative(),
    missed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
    unavailable: z.number().int().nonnegative(),
  }).nullable().optional(),
  topRiskSignals: z.array(z.object({
    id: z.string(),
    kind: z.string(),
    label: z.string(),
    symbols: z.array(z.string()),
    date: z.string().optional(),
    carriedOver: z.boolean().optional(),
  })).optional(),
  degradedSources: z.array(z.string()).optional(),
});
export type DigestWeeklySnapshotSummary = z.infer<typeof DigestWeeklySnapshotSummarySchema>;

export const DigestSnapshotResponseSchema = z.object({
  date: z.string(),
  inputData: DigestSnapshotInputDataSchema.nullable(),
  prevInputData: DigestSnapshotInputDataSchema.nullable(),
  weeklySummary: DigestWeeklySnapshotSummarySchema.nullable().optional(),
  comparison: z.object({
    fromDate: DigestSafetyMapUtcDateSchema,
    toDate: DigestSafetyMapUtcDateSchema,
    supplyComparable: z.boolean(),
  }).refine((comparison) => comparison.fromDate < comparison.toDate, {
    message: "Comparison endpoints must be chronological",
  }).nullable().optional().describe("Actual captured daily endpoints; absent or null means the comparison interval is unproven. Supply deltas additionally require supplyComparable."),
  depegEvents: z.array(DigestSnapshotDepegEventSchema),
  blacklistEvents: z.array(DigestSnapshotBlacklistEventSchema),
  blacklistSummary: z.object({
    totalEvents: z.number().int().nonnegative(),
    knownAmountUsd: z.number().nullable(),
    valuedEvents: z.number().int().nonnegative(),
    unavailableAmountEvents: z.number().int().nonnegative(),
  }).optional().describe("Full unsuppressed UTC-day cohort; blacklistEvents is only the latest 50-row sample. Missing while the requested UTC day is still open, and on legacy snapshots where totals/valuation are unknown."),
});
export type DigestSnapshotResponse = z.infer<typeof DigestSnapshotResponseSchema>;

// Weekly rollups read older editions too. Validate only the consumed fields,
// preserving extra evidence and display blocks for downstream projections.
const persistedCount = z.number().int().nonnegative().nullish();
const persistedRecord = z.object({}).passthrough();
const persistedSymbol = z.object({ symbol: z.string() }).passthrough();
const persistedStrings = z.array(z.string());
export const DigestInputDataRowSchema = DigestSnapshotInputDataSchema.pick({
  totalMcapUsd: true, supplyCoverage: true, degradedSources: true, dataNotes: true,
}).extend({
  activeDepegCount: persistedCount,
  resolvedDepegCount: persistedCount,
  stabilityIndex: z.object({ score: z.number().min(0).max(100), band: z.string() }).passthrough().nullish(),
  biggestSupplyChange: persistedSymbol.extend({ changeUsd: z.number(), currentMcap: z.number() }).nullish(),
  forwardLookOutcomes: z.array(z.object({ triggerId: z.string(), status: z.string() }).passthrough()).optional(),
  topDepegs: z.array(persistedSymbol.extend({
    bps: z.number(), mcapUsd: z.number(), currentPriceUsd: z.number().nullish(),
  })).optional(),
  resolvedDepegs: z.array(persistedSymbol.extend({
    peakBps: z.number(), mcapUsd: z.number(), durationHours: z.number(),
  })).optional(),
  depegSignalKeys: z.object({ active: persistedStrings.nullish(), resolved: persistedStrings.nullish() }).passthrough().nullish(),
  mintBurnFlows: z.object({
    gaugeScore: z.number().min(-100).max(100).nullish(),
    topContributors: z.array(persistedSymbol.extend({ contributionPts: z.number() })).optional(),
    topPressure: z.array(persistedSymbol.extend({ intensity: z.number(), net24hUsd: z.number() })).optional(),
  }).passthrough().nullish(),
  supplyChanges7d: z.array(z.object({ coin: z.string(), change7d: z.number() }).passthrough()).optional(),
  supplyVelocity: z.array(z.object({
    coin: z.string(), change1d: z.number(), change7d: z.number(), signal: z.string(),
  }).passthrough()).optional(),
  yieldAnomalies: z.array(persistedSymbol.extend({
    currentApy: z.number(), apy30d: z.number(), apy7d: z.number().nullish(),
    mcapUsd: z.number().nonnegative(), warnings: persistedStrings,
    sourceTvlUsd: z.number().nonnegative().nullish(), yieldSource: z.string().nullish(),
    stablecoinId: z.string().optional(),
  })).optional(),
  liquidityShifts: z.array(persistedSymbol.extend({ scoreDelta: z.number(), mcapUsd: z.number() })).optional(),
  dewsStress: z.object({
    bandChanges: z.array(persistedSymbol).optional(),
    elevatedCoins: z.array(persistedSymbol.extend({ score: z.number(), mcapUsd: z.number() })).optional(),
    bandChangeCount: persistedCount,
  }).passthrough().refine((stress) =>
    stress.alertPlusMcapUsd == null || stress.alertPlusSupplyCoverage == null ||
    (stress.elevatedCoins != null && stress.bandChanges != null && persistedRecord.safeParse(stress.bandCounts).success)
  ).nullish(),
  editorialCandidates: z.array(z.object({
    id: z.string(), kind: z.string(), title: z.string(), impactScore: z.number(),
    symbols: persistedStrings, headlineFacts: persistedStrings,
  }).passthrough()).optional(),
  gradeTransitions: z.array(persistedRecord).optional(),
  dataQuality: persistedRecord.nullish(),
  blacklistActivity: z.object({ topEvents: z.array(persistedRecord).optional() }).passthrough().nullish(),
  standingConditions: z.array(persistedSymbol.extend({ ageDays: z.number() })).optional(),
  editorialAudit: z.object({
    topCandidateIds: persistedStrings, usableCandidateIds: persistedStrings,
    suppressedCandidateIds: persistedStrings, momentumCandidateIds: persistedStrings,
    requiredLeadCandidateIds: persistedStrings.nullish(), usedCandidateIds: persistedStrings.nullish(),
    modelSuppressedCandidateIds: persistedStrings.nullish(),
  }).passthrough().nullish(),
}).passthrough();
