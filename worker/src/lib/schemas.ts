import { z } from "zod";
import { DexLiquidityBaselineReadFailureSchema, LiquidityHealthSchema } from "@shared/types/status/yield-liquidity";

/** One DefiLlama /coins/{tokens} quote; callers validate each entry separately. */
export const DLPriceEntrySchema = z.object({
  price: z.number(),
  symbol: z.string().optional(),
  timestamp: z.number().optional(),
  confidence: z.number().optional(),
});

/**
 * DefiLlama /coins/{tokens} price envelope. Entries stay unknown so one
 * malformed quote is quarantined per key instead of rejecting its siblings.
 */
export const DLPriceResponseSchema = z.object({
  coins: z.record(z.string(), z.unknown()),
});

export const CmcCategoryCoinSchema = z.object({
  slug: z.string().optional(),
  symbol: z.string(),
  last_updated: z.string().optional(),
  quote: z.object({
    USD: z.object({
      // CMC returns null price for tokens without recent quotes; the
      // downstream loop already skips null/non-positive prices, so accept
      // them here instead of rejecting the whole response.
      price: z.number().nullable().optional(),
      last_updated: z.string().nullable().optional(),
    }),
  }),
});

/** Category envelope; `coins` rows are validated individually by the caller. */
export const CmcCategoryResponseSchema = z.object({
  data: z.object({
    num_tokens: z.number().int().nonnegative(),
    coins: z.array(z.unknown()),
  }),
  status: z
    .object({
      error_code: z.number().optional(),
      error_message: z.string().nullable().optional(),
      timestamp: z.string().optional(),
    })
    .optional(),
});

export const CmcLatestQuoteEntrySchema = z.object({
  id: z.number().int().positive(),
  slug: z.string(),
  symbol: z.string(),
  is_active: z.number().int().optional(),
  platform: z
    .object({
      slug: z.string().nullable().optional(),
      token_address: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  quote: z.union([
    z.object({
      USD: z.object({
        price: z.number().nullable().optional(),
        volume_24h: z.number().nullable().optional(),
        last_updated: z.string().nullable().optional(),
      }),
    }),
    z.array(z.object({
      symbol: z.string(),
      price: z.number().nullable().optional(),
      volume_24h: z.number().nullable().optional(),
      last_updated: z.string().nullable().optional(),
    })),
  ]),
});

/** Latest-quotes envelope; `data` rows are validated individually by the caller. */
export const CmcLatestQuotesResponseSchema = z.object({
  data: z.array(z.unknown()),
});

const JupiterQuotedPriceEntrySchema = z.object({
  usdPrice: z.number(),
  decimals: z.number().int().nonnegative(),
  blockId: z.number().int().positive(),
  priceChange24h: z.number().nullable().optional(),
  createdAt: z.union([z.string(), z.number()]).optional(),
  liquidity: z.number().nullable().optional(),
});

const JupiterSparsePriceEntrySchema = z.object({
  // Jupiter returns sparse entries for unsupported / no-quote mints. These are
  // healthy provider responses, just not usable prices.
  usdPrice: z.null().optional(),
  decimals: z.number().int().nonnegative(),
  blockId: z.number().int().positive().optional(),
  priceChange24h: z.number().nullable().optional(),
  createdAt: z.union([z.string(), z.number()]).optional(),
  liquidity: z.number().nullable().optional(),
});

export const JupiterPriceEntrySchema = z.union([JupiterQuotedPriceEntrySchema, JupiterSparsePriceEntrySchema]);

/** Jupiter price envelope; each mint entry is validated individually by the caller. */
export const JupiterPriceResponseSchema = z.record(z.string(), z.unknown());

export const SolanaSlotResponseSchema = z.object({
  result: z.number().int().positive(),
});

/** LLM digest response JSON */
export const DigestResponseSchema = z.object({
  title: z.string().min(1),
  text: z.string().min(1),
  extended: z.string().min(1),
  meta: z
    .object({
      leadSignalId: z.string().optional(),
      lead: z.string().optional(),
      tone: z.string().optional(),
      coins: z.array(z.string()).optional(),
      usedCandidateIds: z.array(z.string()).optional(),
      suppressedCandidateIds: z.array(z.string()).optional(),
    })
    .optional(),
});

const DexTargetEnrichmentTelemetrySchema = z.array(z.object({
  adapterProfileId: z.string(),
  chain: z.string(),
  candidates: z.number(),
  attempted: z.number(),
  enriched: z.number(),
  dropReasons: z.record(z.string(), z.number()),
})).max(64);

/** Per-chain Uni V3 / Uniswap V4 execution-candidate snapshot decisions made by the source stage. */
const DexUniV3CandidateCarryForwardSchema = z.array(z.discriminatedUnion("outcome", [
  z.object({ chain: z.string(), outcome: z.literal("persisted"), candidates: z.number() }),
  z.object({ chain: z.string(), outcome: z.literal("persist-failed"), candidates: z.number(), error: z.string() }),
  z.object({
    chain: z.string(), outcome: z.literal("carried"), fetchedAt: z.number(), ageSec: z.number(),
    candidates: z.number(), added: z.number(),
  }),
  z.object({
    chain: z.string(), outcome: z.literal("unavailable"),
    reason: z.enum(["missing", "stale", "invalid", "read-failed"]),
  }),
])).max(16);

/** Per-chain subgraph read failures recorded by the source stage. */
const DexSubgraphFailuresSchema = z.array(z.object({
  source: z.enum(["univ3-subgraph", "uniswap-v4-subgraph"]),
  chain: z.string(),
  phase: z.enum(["broad", "exact"]),
  reason: z.enum(["body-over-cap", "http", "graphql", "malformed-response"]),
  timedOut: z.boolean(),
  isolatedPoolIdCount: z.number().int().nonnegative().optional(),
  isolatedPoolIds: z.array(z.string()).max(5).optional(),
})).max(32);

export const DexLiquiditySourceModeSchema = z.enum(["native", "full", "yields-absent", "direct-only"]);

/** Bounded carry across degraded runs, including outages longer than the cron history window. */
const DexLiquidityGuardTotalsSchema = z.object({
  generationId: z.string().min(1),
  coverage: z.number().int().positive(),
  globalTvl: z.number().positive(),
  topTen: z.array(z.object({
    stablecoin_id: z.string().min(1),
    total_tvl_usd: z.number().positive(),
    effective_tvl_usd: z.number().nonnegative(),
  })).length(10).refine((rows) => new Set(rows.map((row) => row.stablecoin_id)).size === 10),
});

// A pre-cutover reference can enforce the ordinary hard stops only.
export const DexLiquidityGuardReferenceSchema = DexLiquidityGuardTotalsSchema.extend({
  methodologyVersion: z.string().regex(/^\d+\.\d+$/),
});

export const DexLiquidityCleanReferenceSchema = DexLiquidityGuardTotalsSchema.extend({
  ratedCoverage: z.number().int().positive(),
  watchlistTvl: z.record(z.string(), z.number().positive()),
});

export const DexLiquidityCronMetadataSchema = z.object({
  sourceMode: DexLiquiditySourceModeSchema.optional(),
  quality: z.object({ degraded: z.boolean().optional() }).optional(),
  sourceModeReason: z.string().optional(),
  degradedReason: z.string().optional(),
  /** Absent before Liquidity v7.68. */
  methodologyVersion: z.string().optional(),
  rowsDropped: z.number().optional(),
  poolRejectionMateriality: z.object({
    candidateRejectedPoolCount: z.number().int().nonnegative().optional(),
  }).passthrough().optional(),
  stagedPoolsMerged: z.number().optional(),
  stagedPoolsSkipped: z.number().optional(),
  stagedPoolsSkippedByExactIdentity: z.number().optional(),
  stagedPoolsSkippedByUniqueDerivedIdentity: z.number().optional(),
  stagedPoolsSkippedByOptionalWildcardIdentity: z.number().optional(),
  stagedPoolsSkippedByAuthoritativeProtocol: z.number().optional(),
  stagedWritebackRows: z.number().optional(),
  stagedWritebackSkippedUntrustedIds: z.number().optional(),
  targetEnrichment: DexTargetEnrichmentTelemetrySchema.optional(),
  targetEnrichmentGroupsOmitted: z.number().optional(),
  graphApiKeyConfigured: z.boolean().nullable().optional(),
  uniV3CandidateCarryForward: DexUniV3CandidateCarryForwardSchema.optional(),
  uniswapV4CandidateCarryForward: DexUniV3CandidateCarryForwardSchema.optional(),
  subgraphFailures: DexSubgraphFailuresSchema.optional(),
  registryEvaluation: z.object({
    evaluatedAtSec: z.number().int().nonnegative(),
    basis: z.literal("registry-read-consumed"),
  }).optional(),
  registryRowsRead: z.number().optional(),
  registryMultiSourcePools: z.number().optional(),
  registryFamilyBySource: z.record(z.string(), z.number()).optional(),
  d1Cost: z.object({
    queries: z.number(),
    rowsRead: z.number(),
    rowsWritten: z.number(),
    coverage: z.enum(["complete", "partial"]),
    reasons: z.array(z.string()),
  }).optional(),
  failedSources: z.array(z.string()).optional().default([]),
  degradedSources: z.array(z.string()).optional().default([]),
  sourceCoverage: z
    .object({
      cleanReference: DexLiquidityCleanReferenceSchema.optional(),
      guardReference: DexLiquidityGuardReferenceSchema.optional(),
      cleanChainTvl: z.object({
        generationId: z.string().trim().min(1),
        tvl: z.record(z.string().min(1), z.number().nonnegative()).refine((values) => Object.keys(values).length > 0),
      }).optional(),
      publicationFloorFailures: z.array(z.string()).optional(),
      ratedCoverage: z.number().int().nonnegative().optional(),
      activityCoverage: z.number().nullable().optional(),
      currentCoverage: z.number().optional(),
      previousCoverage: z.number().nullable().optional(),
      previousCoverageBaselineAvailable: z.boolean().optional(),
      minExpectedCoverage: z.number().nullable().optional(),
      dlYieldsAvailable: z.boolean().optional(),
      dlProtocolsAvailable: z.boolean().optional(),
      currentGlobalTvl: z.number().optional(),
      previousGlobalTvl: z.number().nullable().optional(),
      minExpectedGlobalTvl: z.number().nullable().optional(),
      valueBaselineSource: z
        .enum(["dex_liquidity_global", "cron_metadata_source_complete", "none"])
        .optional(),
      valueBaselineGlobalTvl: z.number().nullable().optional(),
      ignoredPersistedGlobalTvl: z.number().nullable().optional(),
      poolRejectionCoverage: z.object({
        reason: z.enum(["material-pool-rejections", "pool-rejection-attribution-unavailable", "pool-rejection-baseline-unavailable"]).nullable(),
        material: z.boolean().nullable(),
        baselineBeforeSec: z.number().int().nonnegative().optional(),
        baselineTvlUsdByCoin: z.record(z.string(), z.number().finite().nonnegative().nullable()),
        coinsOmitted: z.number().int().nonnegative(),
        coins: z.array(z.object({
          stablecoinId: z.string(), baselineTvlUsd: z.number().finite().nonnegative(),
          currentTvlUsd: z.number().finite().nonnegative(), lossUsd: z.number().finite().nonnegative(),
          lossRatio: z.number().finite().nonnegative(), material: z.boolean(),
        })),
      }).optional(),
      coinTvlStepCount150: z.number().optional(),
      coinTvlStepCount25: z.number().optional(),
      coinTvlStepIds150: z.array(z.string()).optional(),
      coinTvlStepIds150Omitted: z.number().optional(),
      coinTvlStepIds25: z.array(z.string()).optional(),
      coinTvlStepIds25Omitted: z.number().optional(),
      coinTvlStepComparisons: z.number().optional(),
      coinTvlStepMissingBaseline: z.number().optional(),
      coinTvlStepMissingCurrent: z.number().optional(),
      coinTvlStepBaselineUnavailable: z.boolean().optional(),
      coinTvlStepTop: z.array(z.object({
        stablecoinId: z.string(),
        previousTvlUsd: z.number(),
        currentTvlUsd: z.number(),
        ratio: z.number(),
        protocol: z.string().nullable(),
        protocolDeltaUsd: z.number().nullable(),
      })).optional(),
      currentTop10CoveredTvl: z.number().nullable().optional(),
      previousTop10CoveredTvl: z.number().nullable().optional(),
      currentTop10GuardTvl: z.number().nullable().optional(),
      previousTop10GuardTvl: z.number().nullable().optional(),
      baselineReadFailures: z.array(DexLiquidityBaselineReadFailureSchema).optional(),
      currentCoverageClasses: LiquidityHealthSchema.shape.currentCoverageClasses.optional(),
      previousCoverageClasses: LiquidityHealthSchema.shape.previousCoverageClasses.optional(),
      priceObservationCoins: z.number().optional(),
      weakCoverageCoins: z.number().optional(),
      coverageRecoveredCoins: z.number().optional(),
      dsFallbackCoins: z.number().optional(),
      cgTickerFallbackCoins: z.number().optional(),
      measuredBalanceCoveragePct: z.number().optional(),
      syntheticOnlyCoins: z.number().optional(),
      coinsWithoutMeasuredBalances: z.number().optional(),
      coinsGtOnly: z.number().optional(),
      coinsCrawlerOnly: z.number().optional(),
      coinsPriceOnlyNoMeasuredLiquidity: z.number().optional(),
      retainedPoolCountBySourceFamily: z.record(z.string(), z.number()).optional(),
      measuredBalanceTvlBySourceFamily: z.record(z.string(), z.number()).optional(),
      priceObservationCoinsBySourceFamily: z.record(z.string(), z.number()).optional(),
      sourceDegradedFamilies: z.array(z.string()).optional(),
      globalProtocolOverCapUsd: z.number().optional(),
      protocolTvlQuarantine: z
        .object({
          reason: z.literal("fallback-protocol-tvl-exceeds-headroom"),
          poolCount: z.number().int().nonnegative(),
          protocolCount: z.number().int().nonnegative(),
          tvlUsd: z.number().nonnegative(),
        })
        .optional(),
      qualityDriftFlags: z.array(z.string()).optional(),
      cohortDriftFlags: z.array(z.string()).optional(),
      qualityDriftSeverity: z.enum(["none", "medium", "high"]).optional(),
      qualityDriftMetrics: z
        .object({
          previousPriceObservationCoins: z.number().nullable().optional(),
          currentPriceObservationCoins: z.number().optional(),
          priceObservationPctDelta: z.number().nullable().optional(),
          previousMeasuredBalanceCoveragePct: z.number().nullable().optional(),
          currentMeasuredBalanceCoveragePct: z.number().optional(),
          measuredBalanceCoverageDelta: z.number().nullable().optional(),
          previousStagedPoolsMerged: z.number().nullable().optional(),
          currentStagedPoolsMerged: z.number().optional(),
          stagedPoolsMergedPctDelta: z.number().nullable().optional(),
          previousStagedPoolsSkipped: z.number().nullable().optional(),
          currentStagedPoolsSkipped: z.number().optional(),
          stagedPoolsSkippedPctDelta: z.number().nullable().optional(),
          previousWeakCoverageCoins: z.number().nullable().optional(),
          currentWeakCoverageCoins: z.number().optional(),
          weakCoverageDelta: z.number().nullable().optional(),
        })
        .optional(),
      topAssetCoverageDeltas: z
        .array(
          z.object({
            stablecoinId: z.string(),
            previousPoolCount: z.number(),
            currentPoolCount: z.number(),
            poolCountPctDelta: z.number().nullable(),
            previousCoverageConfidence: z.number().nullable(),
            currentCoverageConfidence: z.number().nullable(),
            previousMeasuredShare: z.number().nullable(),
            currentMeasuredShare: z.number().nullable(),
          }),
        )
        .optional(),
      majorTvlCliffs: z
        .array(
          z.object({
            stablecoinId: z.string(),
            previousTvlUsd: z.number(),
            currentTvlUsd: z.number(),
            tvlPctDelta: z.number().nullable(),
          }),
        )
        .optional(),
      qualityDriftCandidates: z
        .array(
          z.object({
            flag: z.string(),
            consecutiveRuns: z.number(),
            baselineValue: z.number(),
            observedValue: z.number(),
            sourceFamilyTvlEvidence: z.object({
              explanation: z.enum(["evaluated", "unavailable"]),
              baselineTvlUsd: z.number().nonnegative().nullable(),
              currentTvlUsd: z.number().nonnegative(),
              unexplainedLossUsd: z.number().nonnegative().nullable(),
            }).optional(),
          }),
        )
        .optional(),
      qualityDriftAccepted: z.array(z.object({
        flag: z.string(),
        baselineValue: z.number(),
        reviewedAt: z.string(),
        expiresAt: z.string().optional(),
        evidenceUrls: z.array(z.string()).optional(),
        reason: z.string(),
      })).optional(),
      qualityDriftRebaselined: z
        .array(
          z.object({
            flag: z.string(),
            baselineValue: z.number(),
            acceptedValue: z.number(),
            runs: z.number(),
            reviewedAt: z.string().optional(),
            expiresAt: z.string().optional(),
            evidenceUrls: z.array(z.string()).optional(),
            reason: z.string().optional(),
          }),
        )
        .optional(),
      nearCoverageGuard: z.boolean().optional().default(false),
      nearValueGuard: z.boolean().optional().default(false),
      nearMajorCoverageGuard: z.boolean().optional().default(false),
      hardCoverageGuard: z.boolean().optional().default(false),
    })
    .optional()
    .default(() => ({
      nearCoverageGuard: false,
      nearValueGuard: false,
      nearMajorCoverageGuard: false,
      hardCoverageGuard: false,
    })),
  measuredTargetFunnel: z.object({
    stageOrigin: z.enum(["scheduled", "recovery"]),
    graphApiKeyConfigured: z.boolean().nullable().optional(),
    sourceSkippedReasons: z.record(z.string(), z.string()).optional(),
    groups: z.array(z.object({
      adapterProfileId: z.string(),
      chain: z.string(),
      candidates: z.number(),
      descriptorResolved: z.number(),
      enriched: z.number(),
      retained: z.number(),
      activeTargets: z.number(),
      dropReasons: z.record(z.string(), z.number()),
    })).max(64),
    groupsOmitted: z.number(),
    sourceFailures: z.array(z.string()).max(32),
    sourceFailuresOmitted: z.number(),
    enrichment: DexTargetEnrichmentTelemetrySchema.optional(),
    enrichmentGroupsOmitted: z.number().optional(),
    uniV3CandidateCarryForward: DexUniV3CandidateCarryForwardSchema.optional(),
    uniswapV4CandidateCarryForward: DexUniV3CandidateCarryForwardSchema.optional(),
  }).optional(),
  curveStableswapPlainAdmissions: z
    .array(
      z.object({
        stablecoinId: z.string(),
        chain: z.string(),
        poolId: z.string(),
        poolAddress: z.string(),
        sourcePriceSpreadRatio: z.number(),
      }),
    )
    .max(32)
    .optional(),
  curveStableswapPlainAdmissionsOmitted: z.number().int().nonnegative().optional(),
  exitRouteSelection: z.object({
    baselineAvailable: z.boolean(),
    baselineUnavailableReason: z.string().nullable(),
    comparedCoins: z.number(),
    unavailableCoins: z.number(),
    changedCoins: z.number(),
    routesAdded: z.number(),
    routesRemoved: z.number(),
    removalReasons: z.record(z.string(), z.number()),
    topCoins: z.array(z.object({
      stablecoinId: z.string(),
      routesAdded: z.number(),
      routesRemoved: z.number(),
      removalReasons: z.record(z.string(), z.number()),
    })).max(25),
    topCoinsOmitted: z.number(),
  }).optional(),
  exitRouteContinuity: z.object({
    baselineAvailable: z.boolean(),
    held: z.number(),
    heldCoins: z.array(z.string()).max(25),
    heldCoinsOmitted: z.number(),
    refused: z.number(),
    refusedReasons: z.record(z.string(), z.number()),
  }).optional(),
  stageRecovery: z.object({
    reason: z.string(),
    sourceSlotStartedAt: z.number(),
    generationId: z.string(),
    stageResult: z.object({
      status: z.string(),
      itemCount: z.number().optional(),
      metadata: z.record(z.string(), z.unknown()),
    }).optional(),
  }).optional(),
  persistence: z
    .object({
      skipped: z.boolean().optional(),
      skippedReason: z.string().nullable().optional(),
    })
    .passthrough()
    .optional(),
});

export type DexLiquidityCronMetadata = z.infer<typeof DexLiquidityCronMetadataSchema>;
export type DexLiquidityProtocolTvlQuarantine = NonNullable<
  NonNullable<DexLiquidityCronMetadata["sourceCoverage"]>["protocolTvlQuarantine"]
>;
